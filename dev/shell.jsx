import React from 'react';
import { createRoot } from 'react-dom/client';
import { createBetterSidebarService } from 'better/service.ts';
import { createSidebarStore } from 'better/shell/state.ts';
import { SidebarRightTabRegistry } from 'sidebar/tab-registry.ts';
import { createSidebarRightController } from 'sidebar/service.ts';
import { createSidebarRightStore } from 'sidebar/stores.ts';
import { getPane } from '@deepseek-ai/dsh-client-ui-dockkit';
const { apply } = window.loadTeamPlugin(React);

const session = 's-main',
  actions = [],
  bodies = new Map();
const effect = (fn) => {
  const stop = fn();
  if (stop) actions.push(stop);
  return stop;
};
const tabs = new SidebarRightTabRegistry({ effect: (fn) => fn() });
const right = createSidebarRightController(tabs, () => {}, {
  autoFullscreen: () => false,
  openWithFocus: (_, open) => open(),
  closeWithFocus: (_, __, close) => close(),
});
const store = createSidebarRightStore(() => ({ kind: 'guide', title: '主页' })).create();
store.actions.open(session);
right.adopt(session, store);
right.show(session);
const better = location.search.includes('better') ? createBetterSidebarService(createSidebarStore()) : null;
const ctx = {
  slots: {
    inject: (_, fn) => fn(),
    register: (entry, Body) => {
      bodies.set(entry.key, { Body, entry });
      return () => bodies.delete(entry.key);
    },
  },
  sidebarRightTabs: tabs,
  sidebarRight: right.controller,
  resources: { register: () => () => {} },
  effect,
  fiber: { isActive: true },
  inject: (_names, attach) => {
    if (better) attach({ ...ctx, betterSidebar: better });
  },
};
apply(ctx);
const home = 'chief-team:overview';
const desc = better?.getTabs().find((tab) => tab.id === home);
if (better && (!desc || tabs.get(home))) throw Error('Better Sidebar entry selection');
if (!better && !tabs.guide().some((g) => g.kind === home)) throw Error('No native guide');
function Overview() {
  if (better) return <desc.component scope={{ sessionId: session }} visible={true} />;
  const { Body, entry } = bodies.get(home);
  return <Body {...entry.inject(session)} useTabInfo={() => ({ tab: { visible: true } })} />;
}
function Shell() {
  const state = React.useSyncExternalStore(store.subscribe, store.getSnapshot);
  const { layout } = state.bySession[session];
  const list = Object.values(layout.tabs).filter((t) => t.kind === 'chief-team-work');
  const current = list.find((t) => t.id === getPane(layout, layout.activePaneId).activeTabId);
  const { Body, entry } = bodies.get('chief-team-work');
  return (
    <main data-session={right.controller.mounted.getSnapshot()} data-mode={better ? 'better' : 'native'}>
      <div id="roster">
        <Overview />
      </div>
      <div id="work">
        <nav>
          {list.map((t) => (
            <span data-id={t.id} aria-current={current?.id === t.id} key={t.id}>
              {t.title}
            </span>
          ))}
        </nav>
        {current && (
          <Body
            key={current.id}
            {...entry.inject(session)}
            useTabInfo={() => ({ tab: { ...current, visible: true } })}
          />
        )}
      </div>
    </main>
  );
}
const root = createRoot(document.getElementById('root'));
root.render(<Shell />);
window.disposeTest = () => {
  root.unmount();
  ctx.fiber.isActive = false;
  for (const end of actions.reverse()) end();
  return [bodies.size, tabs.entries().length, better?.getTabs().length || 0];
};
