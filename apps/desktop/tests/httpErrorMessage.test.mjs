import test from 'node:test';
import assert from 'node:assert/strict';
import { httpErrorMessage } from '../src/api/httpErrorMessage.ts';

test('protocol conflicts display just the actionable message', () => {
  const message = '群聊已被修改，请刷新后重试。';
  const payload = JSON.stringify({ message, code:'invalid_payload', retryable:false, request_id:null });
  assert.equal(httpErrorMessage(409, payload), message);
  assert.equal(httpErrorMessage(409, JSON.stringify(message)), message);
  assert.equal(httpErrorMessage(400, '  缺少标题\n'), '缺少标题');
});

test('empty, broken, and gateway responses do not flood the UI with raw error bodies', () => {
  for (const body of ['', 'null', '{}', '[]', '{"message":0}', '{"message":" "}', '{"incomplete":', '<html>Bad Gateway</html>', 'x'.repeat(241)]) {
    assert.equal(httpErrorMessage(502, body), '请求失败（HTTP 502）');
  }
});
