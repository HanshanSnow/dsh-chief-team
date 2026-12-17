import React, { useRef, useState, useEffect } from 'react';
import { Icon, Seal, Status, Dial } from '../../board-v1/src/icons.jsx';
import { clock, pad, tally } from '../../board-v1/src/workflow.mjs';
import { key } from '../host/teams.mjs';
const duration = (b, t) =>
  Math.floor((t.spent + (t.since == null ? 0 : Math.max(0, b.at - t.since))) / 1000);
const tabs = [
  ['board', 'grid', '任务看板'],
  ['audit', 'review', '审核迭代'],
  ['events', 'history', '操作记录'],
];
const phases = {
  blocked: '审核中断',
  retry: '待重试',
  planning: '待计划',
  work: '进行中',
  review: '审核中',
  revise: '修改中',
  paused: '待决定',
  closed: '已结束',
  passed: '审核通过',
  delivered: '已交付',
};
const labels = [
  ['all', '全部'],
  ['active', '进行中'],
  ['waiting', '待开始'],
  ['done', '已完成'],
];

const reviewerIcon = (name) =>
  name.includes('美术') ? 'art' : name.includes('技术') ? 'code' : 'review';
function Action({ children, icon, go = false, className = '', ...props }) {
  return (
    <button type="button" className={`ef-btn ${go ? 'go' : ''} ${className}`} {...props}>
      {icon && <Icon n={icon} size={16} />}
      {children}
    </button>
  );
}
function Tool({ n, title, onClick, active }) {
  return (
    <button
      type="button"
      className="tool cut"
      title={title}
      aria-label={title}
      onClick={onClick}
      aria-pressed={active}
    >
      <Icon n={n} size={18} />
    </button>
  );
}
function Title({ en, children, action }) {
  return (
    <header className="section-title">
      <div>
        <div className="ef-eyebrow slash">{en}</div>
        <h2>{children}</h2>
      </div>
      {action}
    </header>
  );
}
function Top({ page, go, theme, toggle, back, edit, paused, planned }) {
  return (
    <header className="top">
      <div className="ef-tri" aria-hidden="true">
        <i />
        <i />
        <i />
      </div>
      <div className="top-inner">
        <div className="brand">
          <Seal />
          <b>CHIEF TEAM</b>
        </div>
        <nav aria-label="团队管理">
          {tabs.map(([k, i, n]) => (
            <button
              type="button"
              className="cut"
              key={k}
              disabled={!planned && k !== 'board'}
              aria-current={page === k ? 'page' : undefined}
              onClick={() => go(k)}
            >
              <Icon n={i} />
              {n}
              {k === 'audit' && paused && <span aria-label="待决定">!</span>}
            </button>
          ))}
        </nav>
        <div className="top-actions">
          <button type="button" className="roster-link cut" onClick={back}>
            成员与用量
          </button>
          <Tool n="settings" title="管理团队" onClick={edit} />
          <Tool
            n={theme === 'dark' ? 'sun' : 'moon'}
            title={theme === 'dark' ? '切换浅色' : '切换深色'}
            onClick={toggle}
          />
        </div>
      </div>
    </header>
  );
}
function Overview({ b }) {
  const c = tally(b.tasks);
  return (
    <section className="hero" aria-label="项目概览">
      <div className="project">
        <div className="ef-eyebrow slash">Project overview</div>
        <h1>{b.plan.name}</h1>
        <div className="byline">
          <span>
            <Icon n="team" />
            {b.team.name}
          </span>
          <span>
            <Icon n="chief" />
            Chief <strong>{b.team.chief.model}</strong>
          </span>
        </div>
      </div>
      <Dial tasks={b.tasks} />
      <div className="numbers">
        {[
          ['done', '已完成', pad(c.done)],
          ['active', '进行中', pad(c.active)],
          ['waiting', '待开始', pad(c.waiting)],
          ['elapsed', '总耗时', clock(b.now)],
        ].map(([k, title, val]) => (
          <div className={'metric ' + k} key={k}>
            <span>
              {k === 'elapsed' ? <Icon n="timer" size={15} /> : <i />}
              {title}
            </span>
            <strong className={val.length > 5 ? 'long' : ''}>
              {val}
              {k === 'done' && <small> / {pad(c.all)}</small>}
            </strong>
          </div>
        ))}
      </div>
    </section>
  );
}
function TaskTree({ b, select, selected, filter, setFilter, fold, setFold }) {
  const c = tally(b.tasks);
  const visible = (t) =>
    filter === 'all' ||
    (filter === 'active' ? ['running', 'stopping'].includes(t.status) : t.status === filter);
  const allClosed = b.plan.phases.every((p) => fold.includes(p.id));
  return (
    <section className="panel tasks">
      <Title
        en="Task plan"
        action={
          <div className="filters" role="group" aria-label="任务筛选">
            {labels.map(([k, n]) => (
              <button
                key={k}
                className="cut"
                type="button"
                aria-pressed={filter === k}
                onClick={() => {
                  setFilter(k);
                  if (k !== 'all') setFold([]);
                }}
              >
                {n}
                <b>{c[k]}</b>
              </button>
            ))}
          </div>
        }
      >
        任务计划
      </Title>
      <div className="table-head cols">
        <span>任务描述</span>
        <span>执行模型</span>
        <span>耗时</span>
        <span>状态</span>
        <Tool
          n={allClosed ? 'expand' : 'collapse'}
          title={allClosed ? '展开全部' : '收起全部'}
          onClick={() => setFold(allClosed ? [] : b.plan.phases.map((p) => p.id))}
        />
      </div>
      {!c[filter] && <p className="nothing">没有符合条件的任务。切换到「全部」查看完整计划。</p>}
      {b.plan.phases.map((p) => {
        const items = b.tasks.filter((t) => t.phase === p.id),
          counts = tally(items),
          closed = fold.includes(p.id);
        if (!items.some(visible)) return null;
        return (
          <div key={p.id} className="phase">
            <button
              type="button"
              className="phase-head"
              aria-expanded={!closed}
              onClick={() => setFold(closed ? fold.filter((i) => i !== p.id) : [...fold, p.id])}
            >
              <Icon n={closed ? 'right' : 'down'} size={14} />
              <span className={'phase-id cut ' + (counts.active ? 'current' : '')}>PHASE {p.id}</span>
              <b>{p.name}</b>
              <span className="hatched" />
              <span className="ratio">
                {counts.done} / {counts.all}
              </span>
              {counts.done === counts.all && <Icon n="done" size={16} />}
            </button>
            {!closed &&
              p.stages.map((s) => {
                const group = items.filter((t) => t.stage === s.id && visible(t));
                if (!group.length) return null;
                return (
                  <section key={s.id} className="stage">
                    <h3>
                      <i />
                      STAGE {pad(s.number)} <span>{s.name}</span>
                    </h3>
                    {group.map((t) => (
                      <button
                        type="button"
                        className="task cols"
                        key={t.id}
                        aria-current={t.id === selected ? 'true' : undefined}
                        onClick={() => select(t.id)}
                      >
                        <span className="task-main">
                          <b className="num cut">
                            <em>TASK </em>
                            {pad(t.no)}
                          </b>
                          <strong>{t.title}</strong>
                        </span>
                        <span className="model">
                          {t.locked && <Icon n="lock" size={14} />}
                          <span>{t.model}</span>
                          {t.locked && <span className="sr">用户锁定</span>}
                        </span>
                        <span className="elapsed">
                          {t.status === 'waiting' && !t.spent ? '—' : clock(duration(b, t))}
                        </span>
                        <Status value={t.status} />
                        <span className="tail">
                          <Icon n="right" size={14} />
                        </span>
                      </button>
                    ))}
                  </section>
                );
              })}
          </div>
        );
      })}
      <div className="plan-proof">
        <span>
          <Icon n="review" size={15} />
          Chief 已提交计划
        </span>
        <span>{phases[b.step]}</span>
      </div>
    </section>
  );
}
function Position({ t, b }) {
  const s = b.plan.phases.find((p) => p.id === t.phase).stages.find((v) => v.id === t.stage);
  return (
    <div className="trail">
      PHASE {t.phase}
      <span>/</span>STAGE {pad(s.number)}
      <span>/</span>TASK {pad(t.no)}
    </div>
  );
}
function Details({ t, b, assign, release, busy, view }) {
  return (
    <section className="panel details">
      <Title en="Task details" action={<Status value={t.status} />}>
        任务详情
      </Title>
      <Position b={b} t={t} />
      <h3>{t.title}</h3>
      <p className="desc">{t.desc}</p>
      <dl>
        <div>
          <dt>
            <Icon n="chip" />
            执行模型
          </dt>
          <dd>
            {t.provider} / {t.model}
          </dd>
        </div>
        <div>
          <dt>
            <Icon n="time" />
            累计耗时
          </dt>
          <dd>{t.status === 'waiting' && !t.spent ? '—' : clock(duration(b, t))}</dd>
        </div>
        <div>
          <dt>
            <Icon n={t.locked ? 'lock' : 'branch'} />
            指派方式
          </dt>
          <dd className={t.locked ? 'marked' : ''}>{t.locked ? '用户锁定' : 'Chief 调度'}</dd>
        </div>
      </dl>
      {view && (
        <Action className="full history-link" icon="history" onClick={view}>
          查看工作会话
        </Action>
      )}
      {['work', 'revise'].includes(b.step) && !['starting', 'stopping'].includes(t.raw) && (
        <div className="assign-actions">
          {t.locked && (
            <Action icon="unlock" disabled={busy} onClick={release}>
              解除锁定
            </Action>
          )}
          <Action go icon="assign" disabled={busy} onClick={assign}>
            {t.locked ? '更改指派' : '强制指派'}
            <Icon n="external" size={15} />
          </Action>
        </div>
      )}
    </section>
  );
}
function project(data, at) {
  const b = data.board;
  const phases = [];
  const tasks = b.tasks.map((t) => {
    let p = phases.find((p) => p.name === t.phase);
    if (!p) {
      p = {
        id: phases.length < 26 ? String.fromCharCode(65 + phases.length) : String(phases.length + 1),
        name: t.phase,
        stages: [],
      };
      phases.push(p);
    }
    let s = p.stages.find((s) => s.name === t.stage);
    if (!s) {
      s = { id: t.stage, name: t.stage, number: p.stages.length + 1 };
      p.stages.push(s);
    }
    return {
      ...t,
      raw: t.status,
      phase: p.id,
      title: t.description,
      desc: t.id + ' · ' + t.phase + ' / ' + t.stage,
      status: t.status === 'starting' ? 'running' : t.status,
    };
  });
  return {
    ...b,
    at,
    team: data.team,
    now: Math.max(0, Math.floor(((b.ended ?? at) - b.started) / 1000)),
    plan: { name: b.title, phases },
    tasks,
  };
}
function Assignment({ t, data, busy, apply, cancel }) {
  const [choice, select] = useState(key(t));
  const chosen = data.members.find((m) => key(m) === choice);
  const valid = (m) => m && m.available && m.network && m.authorized && m.registered !== false;
  return (
    <section className="panel">
      <Title en="Assign model">强制指派</Title>
      <h3 className="task-name">{t.description}</h3>
      <div className="routes">
        {data.members.map((m) => (
          <label key={key(m)} className={'route ' + (choice === key(m) ? 'checked' : '')}>
            <input
              type="radio"
              name={'route-' + t.id}
              value={key(m)}
              checked={choice === key(m)}
              onChange={() => select(key(m))}
              disabled={!valid(m) || busy}
            />
            <span>
              <b>{m.model}</b>
              <span>
                {m.provider} · {m.capability}
              </span>
            </span>
            <span>
              {!m.authorized
                ? '未授权'
                : !m.network
                  ? '线路未就绪'
                  : !valid(m)
                    ? '不可用'
                    : key(t) === key(m)
                      ? '当前'
                      : { light: '轻量级', standard: '标准级', flagship: '旗舰级' }[m.tier]}
            </span>
          </label>
        ))}
      </div>
      <p className="note">
        {t.status === 'done'
          ? '这项工作会重新排队。'
          : t.status === 'running' && key(t) !== choice
            ? '先中断原任务，收到停止回执后再由 Chief 按锁定模型派工。此前写入不会撤销。'
            : ''}
        锁定后只有你可以改派或解除锁定。
      </p>
      <div className="actions">
        <Action onClick={cancel}>取消</Action>
        <Action
          go
          disabled={!valid(chosen) || busy}
          icon="lock"
          onClick={() => apply('assign', { task: t.id, provider: chosen.provider, model: chosen.model })}
        >
          {choice === key(t) ? '锁定当前模型' : '确认改派并锁定'}
        </Action>
      </div>
    </section>
  );
}
function Audit({ b, busy, apply, open, full, go }) {
  const { enabled, roles, limit } = b.policy;
  const latest = b.rounds.at(-1);
  const decision = ['paused', 'blocked'].includes(b.step);
  const [confirm, ask] = useState(false);
  const value = b.pending?.text ?? b.latest;
  return (
    <section className="panel summary">
      <Title en="Review loop" action={!full && <Tool n="right" title="查看交付与审核" onClick={go} />}>
        审核与迭代
      </Title>
      <div className="review-line">
        <span>{!enabled ? '迭代已关闭' : b.step === 'work' ? '自动迭代' : phases[b.step]}</span>
        {enabled && (
          <>
            <div className="blocks">
              {limit + b.extra <= 12 &&
                Array.from({ length: limit + b.extra }, (_, i) => (
                  <i key={i} className={i < b.revisions ? 'filled' : ''} />
                ))}
            </div>
            <strong>
              {b.revisions} / {limit + b.extra}
            </strong>
          </>
        )}
      </div>
      {enabled &&
        roles.map((r) => {
          const report = latest?.reports.find((x) => x.id === r.id);
          return (
            <div key={r.id}>
              <div className="reviewer">
                <Icon n={reviewerIcon(r.name)} size={16} />
                <span>{r.name}</span>
                <b>{report?.model ?? r.route?.model ?? '由 Chief 分配'}</b>
              </div>
              {full && (
                <p className="desc">
                  {r.desc}
                  {r.images ? ' · 必须附图' : ''}
                </p>
              )}
            </div>
          );
        })}
      {decision && (
        <div className="note">
          <h3>{b.step === 'paused' ? '达到修改上限，是否继续迭代？' : '审核未完成'}</h3>
          <p>{b.error ?? `已修改 ${b.revisions} 次，已保留最新成果。`}</p>
          {b.step === 'paused' &&
            latest?.reports
              .filter((r) => !r.pass)
              .map((r) => (
                <p key={r.id}>
                  {r.name}：{r.note}
                </p>
              ))}
        </div>
      )}
      {value && (full || decision) && (
        <details className="artifact">
          <summary>查看第 {b.pending?.version ?? b.version} 版交付物</summary>
          <pre>{value}</pre>
        </details>
      )}
      {decision && (
        <div className="actions">
          <Action disabled={busy} onClick={() => apply('end')}>
            结束并保留
          </Action>
          <Action go disabled={busy} onClick={() => apply(b.step === 'paused' ? 'continue' : 'retry')}>
            {b.step === 'paused' ? '再迭代 1 次' : '重试本轮审核'}
          </Action>
        </div>
      )}
      {!full && (
        <Action className="full history-link" icon="review" onClick={go}>
          查看交付与审核
        </Action>
      )}
      {full && (
        <div className="rounds">
          {[...b.rounds].reverse().map((r, i) => (
            <details key={r.version} open={i === 0}>
              <summary>
                第 {r.version} 版 · {r.version === 1 ? '初审' : '复审'}
                <b>{r.reports.every((x) => x.pass) ? '通过' : '退回'}</b>
              </summary>
              {r.reports.map((o) => (
                <div key={o.id}>
                  <strong>
                    {o.name} · {o.pass ? '通过' : '退回'}
                  </strong>
                  <p>
                    {o.model} / {o.note}
                  </p>
                  <button className="record-link" onClick={() => open(o.child)}>
                    查看审核会话 ↗
                  </button>
                </div>
              ))}
            </details>
          ))}
        </div>
      )}
      {full &&
        ['work', 'revise', 'retry'].includes(b.step) &&
        b.tasks.every((t) => !['starting', 'running', 'stopping'].includes(t.raw)) && (
          <div className="actions">
            <Action disabled={busy} onClick={() => (confirm ? apply('cancel') : ask(true))}>
              {confirm ? '确认终止计划' : '终止计划'}
            </Action>
            {confirm && <Action onClick={() => ask(false)}>返回</Action>}
          </div>
        )}
    </section>
  );
}
const elapsed = (at, start) => clock(Math.max(0, Math.floor((at - start) / 1000)));
export function Board({ data, parent, request, refresh, back, edit, open }) {
  const container = useRef(null),
    scroll = useRef(0);
  const [small, narrow] = useState(true),
    [theme, setTheme] = useState(() =>
      matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
    );
  const [filter, setFilter] = useState('all'),
    [fold, setFold] = useState([]),
    [page, setPage] = useState('board');
  const [selected, select] = useState(''),
    [focused, focus] = useState(false),
    [picking, pick] = useState(null),
    [notice, note] = useState(''),
    [busy, lock] = useState(false),
    [tick, tock] = useState(Date.now());
  const action = useRef(null);
  useEffect(() => {
    const obs = new ResizeObserver(([e]) => narrow(e.contentRect.width < 960));
    obs.observe(container.current);
    return () => {
      obs.disconnect();
      action.current?.abort();
    };
  }, []);
  useEffect(() => {
    if (!data.board || data.board.ended) return;
    const timer = setInterval(() => tock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [data.board?.id, data.board?.ended]);
  const b = data.board ? project(data, Math.max(data.board.now ?? 0, tick)) : null;
  const t =
    b?.tasks.find((t) => t.id === selected) ??
    b?.tasks.find((t) => t.status === 'running') ??
    b?.tasks[0];
  const backToList = () => {
    focus(false);
    pick(null);
    requestAnimationFrame(() => {
      if (container.current) container.current.scrollTop = scroll.current;
    });
  };
  const go = (p) => {
    setPage(p);
    focus(false);
    pick(null);
    note('');
    container.current.scrollTop = 0;
  };
  const visit = (id) => {
    const w = data.workers.find((w) => w.id === id);
    if (w) open(w);
    else note('记录尚不可用，请稍后刷新。');
  };
  const apply = async (op, fields = {}) => {
    if (action.current || !b) return;
    if (picking && (picking.id !== t.id || picking.epoch !== t.epoch || picking.status !== t.raw)) {
      pick(null);
      note('任务已更新，请重新确认指派。');
      return;
    }
    const ctrl = (action.current = new AbortController());
    lock(true);
    note('');
    try {
      const result = await request(
        'control',
        { op, parent, team: data.team.id, plan: b.id, seq: b.seq, controlKey: b.controlKey, ...fields },
        ctrl.signal,
      );
      if (!ctrl.signal.aborted) {
        pick(null);
        note(
          result.notified === false
            ? '已记入看板，请向 Chief 发送消息继续。'
            : {
                assign: '指派已锁定',
                unlock: '已交还 Chief 调度',
                continue: '已授权追加一轮',
                end: '已结束并保留',
                retry: '已提交重试',
                cancel: '已终止计划',
              }[op],
        );
      }
    } catch (e) {
      if (!ctrl.signal.aborted) note(e.message);
    } finally {
      if (!ctrl.signal.aborted) {
        lock(false);
        refresh();
      }
      action.current = null;
    }
  };
  const disabled = busy || !b?.online;
  const review = b && (
    <Audit
      b={b}
      busy={disabled}
      apply={apply}
      open={visit}
      full={page === 'audit'}
      go={() => go('audit')}
    />
  );
  const details =
    t &&
    (picking ? (
      <Assignment
        key={picking.id}
        t={t}
        data={data}
        busy={disabled}
        apply={apply}
        cancel={() => pick(null)}
      />
    ) : (
      <Details
        b={b}
        t={t}
        busy={disabled}
        view={t.child ? () => visit(t.child) : null}
        assign={() => pick({ id: t.id, epoch: t.epoch, status: t.raw })}
        release={() => apply('unlock', { task: t.id })}
      />
    ));
  return (
    <div
      className="ct-board ef frame"
      data-theme={theme}
      ref={container}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          if (picking) pick(null);
          else if (focused) backToList();
        }
      }}
    >
      <div className="surface">
        <Top
          {...{ page, go, theme, back, edit }}
          toggle={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
          paused={['paused', 'blocked'].includes(b?.step)}
          planned={!!b}
        />
        <main>
          {b ? (
            <>
              {!(small && focused) && <Overview b={b} />}
              {(!b.online || notice || data.notice) && (
                <div className="note" role="status">
                  {notice || (!b.online ? '会话未运行，请先回到主对话。' : data.notice)}
                </div>
              )}
              {page === 'events' ? (
                <section className="panel logs">
                  <Title en="Activity log">操作记录</Title>
                  {[...b.log].reverse().map((e, i) => (
                    <div className="event" key={i}>
                      <b>{pad(b.seq - i)}</b>
                      <time>{elapsed(e.at, b.started)}</time>
                      <span>{e.text}</span>
                    </div>
                  ))}
                </section>
              ) : page === 'audit' ? (
                review
              ) : small && focused ? (
                <>
                  <Action className="back-button" icon="left" onClick={backToList}>
                    返回任务计划
                  </Action>
                  {details}
                </>
              ) : (
                <div className="split">
                  <TaskTree
                    {...{ b, filter, setFilter, fold, setFold }}
                    selected={t?.id}
                    select={(id) => {
                      select(id);
                      pick(null);
                      note('');
                      if (small) {
                        scroll.current = container.current.scrollTop;
                        focus(true);
                        container.current.scrollTop = 0;
                      }
                    }}
                  />
                  <aside>
                    {!small && details}
                    {review}
                  </aside>
                </div>
              )}
            </>
          ) : (
            <section className="panel pending">
              <Title en="Task plan">当前没有团队任务</Title>
              <p>可以直接和 Chief 聊天。任务开始后，这里会显示计划、执行模型和耗时。</p>
            </section>
          )}
        </main>
      </div>
    </div>
  );
}
