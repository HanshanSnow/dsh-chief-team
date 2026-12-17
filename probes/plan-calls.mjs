// A Chief plan is an exclusive tool; subsequent native delegations may run concurrently.
export const planned = (...ids) => ({
  title: 'Offline check',
  tasks: ids.map((x) => {
    const [id, model] = Array.isArray(x) ? x : [x, x];
    return { id, phase: 'A', stage: '01', description: 'Verify ' + id, provider: 'test', model };
  }),
});
