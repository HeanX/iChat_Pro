'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../../..');
const chat = fs.readFileSync(path.join(ROOT, 'static/js/features/groups.js'), 'utf8').replace(/\r\n/g, '\n');
const profile = fs.readFileSync(path.join(ROOT, 'templates/pages/profile_edit_sidebar.html'), 'utf8');

test('R1-E group submission carries an immutable draft and submit identity', () => {
  assert.match(chat, /groupDraftId = newGroupDraftId/);
  assert.match(chat, /groupSubmitSnapshot = snapshot/);
  assert.match(chat, /"X-Group-Draft": snapshot.draftId/);
  assert.match(chat, /"X-Group-Submit": snapshot.submitId/);
  assert.match(chat, /groupSubmitInFlight/);
  assert.ok(chat.includes('snapshot === groupSubmitSnapshot'));
});

test('R1-E personal profile saves submit explicit field deltas only', () => {
  assert.match(profile, /const allowed = operation === 'birthday'/);
  assert.match(profile, /input.value !== input.defaultValue/);
  assert.doesNotMatch(profile, /const fields = new FormData\(form\);\s*fields.delete\('avatar'\)/);
});

test('R1-E active group drafts are protected when leaving the document', () => {
  assert.ok(chat.includes("addEventListener('beforeunload'"));
  assert.ok(chat.includes('hasActiveGroupDraft() && !groupSubmitInFlight'));
  assert.ok(chat.includes('setGroupDraftEditingLocked(true)'));
  assert.ok(chat.includes('groupSubmitUnknown = true'));
  assert.ok(chat.includes('function removeSelectedMemberStep2(uid) {\n  if (groupSubmitInFlight || groupSubmitUnknown) return;'));
  assert.ok(chat.includes('if (groupSubmitInFlight || groupSubmitUnknown) return;'));
  assert.ok(chat.includes("err?.status === 503 && err.code === 'group_avatar_unavailable'"));
});
