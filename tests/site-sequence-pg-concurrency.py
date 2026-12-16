#!/usr/bin/env python3
"""Offline PostgreSQL 16 multi-session test; never reads .env or uses a network DB.
Run with psycopg installed, TMPDIR set, and L4P_TEST_PG_ROOT containing usr/lib/postgresql/16/bin.
"""
import concurrent.futures as cf
import json
import os
from pathlib import Path
import subprocess
import time
import psycopg

REPO = Path(__file__).resolve().parents[1]
RUN = Path(os.environ['TMPDIR']) / ('sspg-' + str(os.getpid()))
RUN.mkdir(mode=0o700)
BIN = Path(os.environ['L4P_TEST_PG_ROOT']) / 'usr/lib/postgresql/16/bin'
ENV = {'PATH': '/usr/bin:/bin', 'HOME': str(Path.home()), 'LANG': 'C.UTF-8'}
BUYER = '00000000-0000-4000-8000-000000000001'
STAGE = '00000000-0000-4000-8000-000000000003'
PIPE = '00000000-0000-4000-8000-000000000002'

def command(*args):
    return subprocess.run(list(map(str,args)), env=ENV, text=True, capture_output=True, check=True).stdout

def connect():
    return psycopg.connect(host=str(RUN), port=55442, dbname='postgres', autocommit=True,
                           options='-c statement_timeout=10000 -c lock_timeout=8000')

def intake(c, phone, idem):
    return c.execute('select site_lead_intake(%s,%s,%s,%s,%s,%s,%s,%s)',
                     (BUYER, PIPE, STAGE, 'Synthetic', phone, 'fixture', '{}', idem)).fetchone()[0]

def wait_lock(admin, pid):
    until = time.monotonic() + 5
    while time.monotonic() < until:
        if admin.execute("select 1 from pg_stat_activity where pid=%s and wait_event_type='Lock'", (pid,)).fetchone():
            return
        time.sleep(.02)
    raise AssertionError('second session never waited on database lock')

started = False
try:
    command(BIN/'initdb', '-D', RUN/'data', '-A', 'trust', '--no-locale', '--encoding=UTF8')
    command(BIN/'pg_ctl', '-D', RUN/'data', '-l', RUN/'server.log', '-o', f"-k {RUN} -p 55442 -h ''", '-w', 'start')
    started = True
    schema = subprocess.check_output(['node', '-e', "process.stdout.write(require('./tests/site-sequence-fixture.cjs').fixtureSql())"], cwd=REPO, text=True)
    with connect() as admin, connect() as a, connect() as b, cf.ThreadPoolExecutor() as pool:
        admin.execute(schema)
        admin.execute("select save_sequence(%s,null,%s,%s)", (BUYER,json.dumps({'name':'Synthetic','trigger_stage_id':STAGE}),json.dumps([{'delay_hours':0,'step_type':'send_template','custom_body':'synthetic'}])))
        for i, same_phone in enumerate([True, False]):
            phone = f'1555555010{i}'
            a.execute('begin')
            first = intake(a, phone, f'key{i}')
            future = pool.submit(intake,b,phone if same_phone else '15555550999',f'other{i}' if same_phone else f'key{i}')
            wait_lock(admin,b.info.backend_pid)
            assert admin.execute('select count(*) from leads where id=%s',(first['lead_id'],)).fetchone()[0] == 0
            a.execute('commit')
            second = future.result(timeout=10)
            assert second['lead_id'] == first['lead_id'] and not second['created']
            assert admin.execute('select count(*) from sequence_enrollments where lead_id=%s',(first['lead_id'],)).fetchone()[0] == 1
            print('PASS concurrent', 'phone dedupe' if same_phone else 'idempotency', flush=True)
        a.execute('begin')
        fresh = intake(a,'15555550300','inbound')
        eid = a.execute('select id from sequence_enrollments where lead_id=%s',(fresh['lead_id'],)).fetchone()[0]
        # A lead is not externally discoverable until its enrollment commits too.
        assert admin.execute('select count(*) from leads where id=%s',(fresh['lead_id'],)).fetchone()[0] == 0
        assert admin.execute('select count(*) from sequence_enrollments where id=%s',(eid,)).fetchone()[0] == 0
        a.execute('commit')
        b.execute("insert into whatsapp_messages(buyer_id,lead_id,direction,from_phone,to_phone,body,sent_at) values(%s,%s,'in','15555550300','15555550400','reply',clock_timestamp())",(BUYER,fresh['lead_id']))
        assert admin.execute('select * from claim_legacy_sequence(%s)',(eid,)).fetchall() == []
        assert admin.execute('select status,stop_reason from sequence_enrollments where id=%s',(eid,)).fetchone() == ('stopped','replied')
        print('PASS atomic visibility and post-commit reply: no send admission', flush=True)
        # An in-flight disable commits before intake reaches its locked sequence read.
        a.execute('begin')
        a.execute('update sequences set enabled=false')
        future = pool.submit(intake,b,'15555550500','disabled')
        wait_lock(admin,b.info.backend_pid)
        a.execute('commit')
        fresh = future.result(timeout=10)
        assert admin.execute('select count(*) from sequence_enrollments where lead_id=%s',(fresh['lead_id'],)).fetchone()[0] == 0
        print('PASS concurrent disable: no enrollment in disabled sequence', flush=True)
        assert admin.execute("select count(*) from whatsapp_messages where direction='out'").fetchone()[0] == 0
        print('PASS no outbound messages; four concurrency scenarios passed', flush=True)
finally:
    if started:
        command(BIN/'pg_ctl','-D',RUN/'data','-m','immediate','-w','stop')
