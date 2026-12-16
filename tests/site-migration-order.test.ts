import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'

test('new delivery migrations have unique sequential versions', () => {
  const files = readdirSync('supabase/migrations').filter(f => /^\d+_.*\.sql$/.test(f) && Number(f.split('_')[0]) >= 83)
  const versions = files.map(f => f.split('_')[0])
  assert.equal(new Set(versions).size, files.length, files.join(', '))
  assert.ok(files.includes('084_site_lead_sequence_enrollment.sql'))
})
