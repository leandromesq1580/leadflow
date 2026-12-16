#!/usr/bin/env python3
"""Offline PG16: real inbound/worker lock inversion and admin/enrollment races.
Requires psycopg, TMPDIR and L4P_TEST_PG_ROOT. No network, .env or outbound transport.
"""
import concurrent.futures as cf
import os
from pathlib import Path
import subprocess
import time
import uuid
import psycopg
from psycopg.types.json import Jsonb

REPO = Path(__file__).resolve().parents[1]
RUN = Path(os.environ['TMPDIR']) / ('adminpg-' + str(os.getpid()))
RUN.mkdir(mode=0o700)
BIN = Path(os.environ['L4P_TEST_PG_ROOT']) / 'usr/lib/postgresql/16/bin'
BUYER = '00000000-0000-4000-8000-000000000001'
ACTOR = '00000000-0000-4000-8000-000000000099'
STAGE = '00000000-0000-4000-8000-000000000003'

def command(*args):
    return subprocess.run(list(map(str,args)), text=True, capture_output=True, check=True).stdout

def connect():
    return psycopg.connect(host=str(RUN),port=55443,dbname='postgres',autocommit=True,
                          options='-c statement_timeout=10000 -c lock_timeout=8000 -c deadlock_timeout=100ms')

def wait_lock(c, pid, blocker):
    until = time.monotonic()+5
    while time.monotonic()<until:
        if c.execute('select %s = any(pg_blocking_pids(%s))',(blocker,pid)).fetchone()[0]:
            return
        time.sleep(.01)
    raise AssertionError('expected blocking edge not observed')

def claim(c, lead, seq, snap):
    return c.execute('select claim_admin_first_send(%s,%s,%s,%s,%s,%s,%s,%s,%s,null)',
        (ACTOR,BUYER,lead,seq,uuid.uuid4(),Jsonb(snap),'Hello','15555550100','15555550101')).fetchone()[0]

def enroll(c, lead, seq):
    return c.execute('select id from enroll_sequence(%s,%s,%s,now())',(BUYER,seq,lead)).fetchone()[0]

def expect_error(future, message):
    try:
        future.result(timeout=10)
    except psycopg.Error as e:
        assert message in str(e), str(e)
    else:
        raise AssertionError('expected '+message)

started=False
try:
    command(BIN/'initdb','-D',RUN/'data','-A','trust','--no-locale','--encoding=UTF8')
    command(BIN/'pg_ctl','-D',RUN/'data','-l',RUN/'server.log','-o',f"-k {RUN} -p 55443 -h ''",'-w','start')
    started=True
    schema=subprocess.check_output(['node','-e',"process.stdout.write(require('./tests/site-sequence-fixture.cjs').fixtureSql())"],cwd=REPO,text=True)
    with connect() as admin, connect() as a, connect() as b, cf.ThreadPoolExecutor() as pool:
        admin.execute(schema)
        admin.execute('alter table buyers add column name text, add column email text, add column phone text; alter table templates add column name text, add column body text;')
        admin.execute((REPO/'supabase/migrations/083_admin_sequence_first_send.sql').read_text())
        admin.execute('update buyers set auth_user_id=%s,is_admin=true',(ACTOR,))
        template=uuid.uuid4()
        admin.execute("insert into templates(id,buyer_id,is_system,type,name,body) values(%s,%s,false,'whatsapp','Welcome','Hello')",(template,BUYER))
        seq=admin.execute('select id from save_sequence(%s,null,%s,%s)',(BUYER,Jsonb({'name':'Legacy','trigger_stage_id':STAGE}),Jsonb([{'delay_hours':0,'step_type':'send_template','template_id':str(template)}]))).fetchone()[0]
        ai=admin.execute('select id from save_sequence(%s,null,%s,null)',(BUYER,Jsonb({'name':'AI','mode':'ai_until_reply','ai_config':{'initial_delay_minutes':0,'timezone':'UTC','start':'00:00','end':'23:59','days':[0,1,2,3,4,5,6]}}))).fetchone()[0]
        admin.execute('update sequences set enabled=true where id=%s',(ai,))
        def new_lead():
            return admin.execute("insert into leads(name,phone,assigned_to) values('Synthetic','15555550101',%s) returning id",(BUYER,)).fetchone()[0]
        # Worker owns enrollment; real inbound owns lead then waits for enrollment.
        # Updating the worker row must NOT attempt to take the lead lock again.
        for mode, sequence in [('legacy',seq),('ai_until_reply',ai)]:
            lead=new_lead(); eid=enroll(admin,lead,sequence)
            a.execute('begin')
            a.execute('select 1 from sequence_enrollments where id=%s for update',(eid,))
            future=pool.submit(b.execute,"insert into whatsapp_messages(buyer_id,lead_id,direction,from_phone,to_phone,body,sent_at) values(%s,%s,'in','15555550101','15555550100','STOP',clock_timestamp())",(BUYER,lead))
            wait_lock(admin,b.info.backend_pid,a.info.backend_pid)
            try:
                a.execute('update sequence_enrollments set attempts=attempts+1,lease_until=now() where id=%s',(eid,))
                a.execute('update sequence_enrollments set buyer_id=buyer_id where id=%s',(eid,))
                a.execute('commit')
                future.result(timeout=10)
            finally:
                a.execute('rollback')
            assert admin.execute('select status,stop_reason from sequence_enrollments where id=%s',(eid,)).fetchone()==('stopped','optout')
            assert admin.execute('select * from claim_'+('ai' if mode=='ai_until_reply' else 'legacy')+'_sequence(%s)',(eid,)).fetchall()==[]
            print('PASS worker/inbound lock order:',mode,flush=True)
        # Admin wins: insert waits on lead, then reservation rejects enrollment.
        lead=new_lead()
        snap=admin.execute('select admin_first_send_snapshot(%s,%s,%s,%s)',(ACTOR,BUYER,lead,seq)).fetchone()[0]
        a.execute('begin'); assert claim(a,lead,seq,snap)
        future=pool.submit(enroll,b,lead,seq)
        wait_lock(admin,b.info.backend_pid,a.info.backend_pid)
        a.execute('commit'); expect_error(future,'first_send_reserved')
        assert admin.execute('select count(*) from sequence_enrollments where lead_id=%s',(lead,)).fetchone()[0]==0
        assert not claim(admin,lead,seq,snap)
        print('PASS admin-first: enrollment blocked and new operation cannot reclaim',flush=True)
        # Enrollment wins: admin must re-read under the same lead lock and reject.
        lead=new_lead()
        snap=admin.execute('select admin_first_send_snapshot(%s,%s,%s,%s)',(ACTOR,BUYER,lead,seq)).fetchone()[0]
        a.execute('begin'); eid=enroll(a,lead,seq)
        future=pool.submit(claim,b,lead,seq,snap)
        wait_lock(admin,b.info.backend_pid,a.info.backend_pid)
        a.execute('commit'); expect_error(future,'first_send_blocked')
        assert admin.execute('select count(*) from admin_sequence_first_sends where lead_id=%s',(lead,)).fetchone()[0]==0
        print('PASS enrollment-first: admin reservation blocked',flush=True)
        # No UPDATE can retarget a pre-existing row to bypass INSERT reservation.
        reserved=admin.execute('select lead_id from admin_sequence_first_sends limit 1').fetchone()[0]
        try:
            admin.execute('update sequence_enrollments set lead_id=%s where id=%s',(reserved,eid))
        except psycopg.Error as e:
            assert 'enrollment_identity_immutable' in str(e),str(e)
        else:
            raise AssertionError('retarget bypass allowed')
        assert admin.execute("select count(*) from whatsapp_messages where direction='out'").fetchone()[0]==0
        print('PASS identity immutable; no outbound messages; five scenarios passed',flush=True)
finally:
    if started:
        command(BIN/'pg_ctl','-D',RUN/'data','-m','immediate','-w','stop')
