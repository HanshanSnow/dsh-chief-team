import assert from 'node:assert/strict';

const names = ['team_plan', 'team_reopen', 'team_retry', 'team_route', 'team_status', 'team_submit'];
const filter = (tools) =>
  (tools ?? [])
    .map((t) => t.name)
    .filter((n) => names.includes(n))
    .sort();
export function checkScope(ctx, agent, enabled) {
  assert.deepEqual(filter(ctx.tools.getAll(agent)), enabled ? names : []);
  for (const name of names) assert.equal(!!ctx.tools.get(name, agent), enabled, name);
}
export function checkRequest(options, enabled) {
  assert(options, 'Expected a physical model call');
  assert.deepEqual(filter(options.tools), enabled ? names : [], String(options.sessionId));
}
// DSH preserves past system blocks. The most recent admission and its notice determine
// whether a section is still in force, not its presence anywhere in the transcript.
export function roster(options) {
  const sections = [];
  for (const msg of options.messages) {
    if (msg.role !== 'system') continue;
    for (const item of msg.source?.sections ?? []) {
      if (item.name !== 'chief-team:roster') continue;
      sections.push({
        text: msg.content[item.contentIndex]?.text,
        notice: (item.noticeIndex ?? []).map((i) => msg.content[i].text).join('\n'),
      });
    }
  }
  return sections;
}
export function checkExit(options) {
  checkRequest(options, false);
  const sections = roster(options);
  assert(
    sections.length >= 2 && sections[0].text.includes('当前团队的主管'),
    'Expected retained team history',
  );
  assert.equal(sections.at(-1).text, '');
  assert.match(sections.at(-1).notice, /earlier instructions from chief-team:roster no longer apply/);
}
