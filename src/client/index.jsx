import React, { useState, useEffect } from 'react';
import { Overview, Worklog, Mark } from './panels.jsx';
import { Board } from './board.jsx';
import { Editor } from './editor.jsx';
import css from './style.css';

export const inject = ['slots', 'sidebarRight', 'sidebarRightTabs', 'resources'];
const overview = 'chief-team:overview';
const work = 'chief-team-work';
const base = `dsh-resource://${work}/`;
const keyOf = (parent, id) => base + [parent, id].map(encodeURIComponent).join('/');
function readKey(value) {
  if (typeof value !== 'string' || !value.startsWith(base)) return;
  try {
    const parts = value.slice(base.length).split('/').map(decodeURIComponent);
    if (parts.length === 2 && parts.every((p) => p && p.length <= 256) && keyOf(...parts) === value)
      return parts;
  } catch {
    /* invalid navigation, never resolve a different session */
  }
}
async function request(action, body, signal) {
  const { controlKey, ...payload } = body;
  const result = await fetch(new URL('chief-team/api', document.baseURI), {
    method: 'POST',
    signal,
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    headers: {
      'content-type': 'application/json',
      'x-chief-team': '1',
      ...(controlKey ? { 'x-chief-action': controlKey } : {}),
    },
    body: JSON.stringify({ ...payload, action }),
  });
  const data = await result.json();
  if (!result.ok || !data.ok) throw new Error(data.message || '暂时无法读取团队数据');
  return data.value;
}
function useSnapshot(action, parent, id, visible, version) {
  const [state, set] = useState({});
  const key = JSON.stringify([action, parent, id]);
  useEffect(() => {
    if (!visible || !parent) return;
    const ctrl = new AbortController();
    let timer;
    const read = async () => {
      try {
        const value = await request(action, { parent, id }, ctrl.signal);
        if (!ctrl.signal.aborted) set({ key, value });
      } catch (e) {
        if (!ctrl.signal.aborted) set({ key, error: e.message });
      } finally {
        if (!ctrl.signal.aborted) timer = setTimeout(read, 2300);
      }
    };
    read();
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [key, visible, version]);
  return state.key === key ? state : {};
}
function Home({ parent, visible, open }) {
  const [editing, edit] = useState(false);
  const [mode, setMode] = useState('auto');
  const [version, refresh] = useState(0);
  const state = useSnapshot('snapshot', parent, null, visible && !editing, version);
  if (editing)
    return (
      <Editor
        parent={parent}
        request={request}
        exit={() => {
          edit(false);
          refresh((v) => v + 1);
        }}
      />
    );
  const data = state.value;
  if (data?.team && (mode === 'board' || (mode === 'auto' && data.board)))
    return (
      <Board
        key={data.team.id + ':' + (data.board?.id ?? '')}
        {...{ data, parent, request, open }}
        refresh={() => refresh((v) => v + 1)}
        edit={() => edit(true)}
        back={() => setMode('roster')}
      />
    );
  return <Overview state={state} board={() => setMode('board')} edit={() => edit(true)} open={open} />;
}
function Detail({ parent, child, visible }) {
  const state = useSnapshot('detail', parent, child, visible, 0);
  return <Worklog state={state} />;
}
function registerBody(ctx, id, Body) {
  return ctx.slots.inject('sidebar.right.pane.tab', () =>
    ctx.slots.register(
      {
        name: 'sidebar.right.pane.tab',
        key: id,
        inject: (sessionId) => ({ seat: sessionId }),
      },
      Body,
    ),
  );
}
export function apply(ctx) {
  const labels = new Map();
  const run = (fn, name) => ctx.effect(fn, 'chief-team: ' + name);
  run(() => {
    const node = document.createElement('style');
    node.textContent = css + '\n' + CT_BOARD_STYLE;
    document.head.append(node);
    return () => node.remove();
  }, 'styles');
  run(
    () =>
      ctx.resources.register({
        protocol: work,
        async *open(address, { signal }) {
          const pair = readKey(address);
          if (!pair || signal.aborted) return;
          yield { ok: true, value: { parent: pair[0], id: pair[1] } };
          if (!signal.aborted)
            await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        },
      }),
    'work addresses',
  );
  run(
    () =>
      ctx.sidebarRightTabs.register({
        id: work,
        kind: work,
        patterns: [base + '**'],
        canOpen: (value) => !!readKey(value),
        title: (address) => labels.get(address) || '工作记录',
        keepMounted: true,
      }),
    'work tabs',
  );
  run(
    () =>
      registerBody(ctx, work, function Body({ useTabInfo, seat }) {
        const { tab } = useTabInfo();
        const pair = readKey(tab.contentId);
        if (!pair || pair[0] !== seat)
          return <div className="ct-root ct-notice">当前会话不能查看这份工作记录。</div>;
        return <Detail key={tab.contentId} parent={seat} child={pair[1]} visible={tab.visible} />;
      }),
    'work log',
  );
  const render = (parent, visible) => (
    <Home
      key={parent}
      parent={parent}
      visible={visible}
      open={(row) => {
        if (!parent || ctx.sidebarRight.mounted.getSnapshot() !== parent) return;
        const address = keyOf(parent, row.id);
        if (labels.size >= 128) labels.delete(labels.keys().next().value);
        labels.set(address, row.name);
        ctx.sidebarRight.openResource(address, { kind: work, revealIfOpened: true });
      }}
    />
  );
  const title = '智能体团队',
    description = '查看任务看板、模型指派、审核和 Token 用量';
  const native = () => {
    const off = ctx.sidebarRightTabs.register({
      id: overview,
      kind: overview,
      title: () => title,
      guide: [
        { id: overview, title: () => title, order: 42, description: () => description, icon: Mark },
      ],
      keepMounted: true,
    });
    const body = registerBody(ctx, overview, function Body({ seat, useTabInfo }) {
      return render(seat, useTabInfo().tab.visible);
    });
    return () => {
      body();
      off();
    };
  };
  let alive = true,
    fallback;
  run(() => {
    fallback = native();
    return () => {
      alive = false;
      fallback?.();
      labels.clear();
    };
  }, 'native entry');
  ctx.inject(['betterSidebar'], (scope) => {
    scope.effect(() => {
      fallback?.();
      fallback = undefined;
      const off = scope.betterSidebar.registerTab({
        id: overview,
        title,
        description,
        order: 42,
        single: true,
        icon: (size) => <Mark size={size} />,
        component: ({ scope, visible }) => render(scope.sessionId, visible),
      });
      return () => {
        off();
        if (alive && ctx.fiber.isActive !== false) fallback = native();
      };
    }, 'chief-team: Better Sidebar');
  });
}
