import assert from 'node:assert/strict';
import test from 'node:test';
import { directKey, directQuestion, sameContact } from '../src/utils/directQuestion.ts';

const peer = { user_id:'u', handle:'zhou', display_name:'周明', aliases:['小周'] };

test('trust is bound to this server, account and exact contact identity', () => {
  assert.notEqual(directKey('s','a'), directKey('other','a'));
  assert.notEqual(directKey('s','a'), directKey('s','b'));
  assert.equal(directKey('s/','a'), directKey('s','a'));
  assert.ok(sameContact(peer,peer));
  for (const key of ['user_id','handle','display_name']) assert.equal(sameContact(peer,{...peer,[key]:'changed'}),false);
});

test('direct questions are one plain line with a strictly limited payload', () => {
  for (const input of ['','  text','x\ny','@agent','a'.repeat(301),'/Users/me','C:\\Users','~/file',
    '查一下app.ts','return x;','def foo =','<link>','[x](url)','api\u200Bkey']) {
    assert.equal(directQuestion(peer,input,'stable'),null,input);
  }
  assert.deepEqual(directQuestion(peer,'旧版会继续请求吗？','stable'),{
    recipient_id:'u',creation_id:'stable',title:'旧版会继续请求吗？',
    opening_brief:{question:'旧版会继续请求吗？',evidence:[],ask:[]},
  });
});
