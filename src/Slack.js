/**
 * Slack: the only code that calls UrlFetchApp. Never throws; every failure is a SlackResult with ok:false.
 * The bot token is read only by getSlackToken_() and sent only in the Authorization header. Every error string is
 * redacted with SeatCore.redactSecret before it leaves this file.
 */

var SLACK_API_ = 'https://slack.com/api/';

function getSlackToken_() {
  var v = getProp_('SLACK_BOT_TOKEN');
  if (v === null || v === undefined) return null;
  var t = String(v).trim();
  return t === '' ? null : t;
}

function slackStepFor_(method) {
  if (method === 'users.lookupByEmail') return 'lookup';
  if (method === 'chat.postMessage') return 'post';
  if (method === 'auth.test') return 'auth';
  return method;
}

function slackCall_(method, params, token) {
  var step = slackStepFor_(method);
  var result;
  try {
    var resp = UrlFetchApp.fetch(SLACK_API_ + method, {
      method: 'post',
      payload: params,
      headers: { Authorization: 'Bearer ' + token },
      muteHttpExceptions: true
    });
    result = SeatCore.classifySlackResponse(step, resp.getResponseCode(), resp.getHeaders(), resp.getContentText());
  } catch (e) {
    var message = e && e.message !== undefined ? e.message : e;
    result = { ok: false, error: step + ': fetch_error ' + message };
  }
  if (!result.ok) result.error = SeatCore.redactSecret(result.error, token);
  return result;
}

function sendSlackDm_(token, email, text) {
  var lookup = slackCall_('users.lookupByEmail', { email: email }, token);
  if (!lookup.ok) return lookup;
  var userId = lookup.data && lookup.data.user && lookup.data.user.id;
  if (!userId) return { ok: false, error: SeatCore.redactSecret('lookup: bad_response', token) };
  return slackCall_('chat.postMessage', {
    channel: userId,
    text: text,
    unfurl_links: 'false',
    unfurl_media: 'false'
  }, token);
}

function slackAuthTest_(token) {
  return slackCall_('auth.test', {}, token);
}
