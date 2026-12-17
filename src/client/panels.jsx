import React from 'react';

const fmt = (n) => (Number.isFinite(n) ? n.toLocaleString('en-US') : '—');
const levels = { flagship: '旗舰级', standard: '标准级', light: '轻量级' };
export function Mark({ size = 18 }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="9" y="2.5" width="6" height="6" rx="2" />
      <path d="M12 9v3M5 15v-3h14v3" />
      <rect x="2" y="15" width="6" height="6" rx="2" />
      <rect x="16" y="15" width="6" height="6" rx="2" />
    </svg>
  );
}
function State({ value }) {
  const labels = {
    working: '工作中',
    queued: '排队中',
    done: '已完成',
    failed: '失败',
    stopped: '已停止',
    waiting: '待确认',
    idle: '就绪',
    outdated: '旧版',
    stopping: '等待停止',
    timeout: '确认超时',
    unknown: '待核对',
  };
  return <span className={'ct-state ' + value}>{labels[value] || '未知'}</span>;
}
export function Notice({ state }) {
  return (
    <div className="ct-notice" role="status">
      {state.error || '正在同步…'}
    </div>
  );
}
function Usage({ rows = [] }) {
  const total = rows.reduce((sum, r) => sum + (r.total || 0), 0);
  const partial = rows.some((r) => r.partial || r.total == null);
  return (
    <section className="ct-meter">
      <header>
        <h3>Token 用量</h3>
        <strong>{rows.some((r) => r.total != null) ? fmt(total) : '—'}</strong>
      </header>
      {partial && <p className="ct-dim">仅统计已报告的用量</p>}
      {!rows.length && <p>等待模型报告用量</p>}
      {rows.map((r, i) => (
        <details key={r.provider + '/' + r.model}>
          <summary>
            <span className="ct-row">
              <span className="ct-elide" title={r.provider + '/' + r.model}>
                {r.model}
              </span>
              <b>{fmt(r.total)}</b>
            </span>
            <span className="ct-track">
              <i
                style={{
                  width: `${total ? Math.min(100, (100 * (r.total || 0)) / total) : 0}%`,
                  background: ['#238371', '#5377c8', '#cd8745', '#9372bc'][i % 4],
                }}
              />
            </span>
          </summary>
          <p>
            {r.provider} · {r.calls} 次请求 · {r.retries ?? 0} 次重试
            <br />
            输入 {fmt(r.input)}　输出 {fmt(r.output)}
            <br />
            缓存读取 {fmt(r.cacheRead)}　写入 {fmt(r.cacheWrite)}
          </p>
        </details>
      ))}
    </section>
  );
}
export function Overview({ state, edit, open, board }) {
  const data = state.value;
  return (
    <div className="ct-root">
      <header className="ct-top">
        <h2>
          <Mark />
          智能体团队
        </h2>
        <button onClick={edit}>管理团队</button>
      </header>
      {!data ? (
        <Notice state={state} />
      ) : !data.team ? (
        <section className="ct-empty">
          <Mark size={32} />
          <h3>{data.count ? '在模型列表中选择团队' : '组建你的第一支团队'}</h3>
          <p>
            {data.count
              ? '选择团队后，在主会话向 Chief 发送任务。'
              : '先指定主管与工作模型，再在模型列表中选择这支团队。'}
          </p>
          <button className="ct-primary" onClick={edit}>
            {data.count ? '查看团队' : '新建团队'}
          </button>
        </section>
      ) : (
        <>
          <section>
            <header>
              <h3>{data.team.name}</h3>
              <small>{data.workers.length} 项派工</small>
            </header>
            <div className="ct-chief">
              <span>Chief</span>
              <b>{data.team.chief.model}</b>
            </div>
            <button className="ct-board-link" onClick={board}>
              任务看板　
              {data.board
                ? data.board.tasks.filter((t) => t.status === 'done').length +
                  ' / ' +
                  data.board.tasks.length
                : '等待计划'}
              　↗
            </button>
            {!!data.members?.length && (
              <details className="ct-availability">
                <summary>
                  当前可派 {data.members.filter((m) => m.network && m.authorized && m.available).length}{' '}
                  / {data.members.length} 个模型
                </summary>
                {data.members.map((m) => (
                  <div className="ct-row" key={m.provider + '/' + m.model}>
                    <span>
                      {m.provider} / {m.model}
                    </span>
                    <small>
                      {m.registered === false
                        ? '提供方未连接'
                        : !m.network
                          ? '代理未就绪'
                          : !m.available
                            ? '目录不可用'
                            : !m.authorized
                              ? '未授权'
                              : '可派工'}
                    </small>
                  </div>
                ))}
                <p>按宿主注册状态、模型目录和当前子代理授权判断，不做付费连通性测试。</p>
              </details>
            )}
            {data.notice && <p className="ct-alert">{data.notice}</p>}
            {data.workers.length === 0 && <p>尚未派工。Chief 可按成员能力和额度选择工作模型。</p>}
            <div className="ct-tree">
              {data.workers.map((row) => (
                <button key={row.id} onClick={() => open(row)} data-work={row.id}>
                  <span className="ct-row">
                    <b className="ct-elide">{row.name}</b>
                    <State value={row.status} />
                  </span>
                  <span className="ct-elide ct-task">{row.task}</span>
                  <span className="ct-hint">
                    {row.model} · {row.roleId ? '审核' : levels[row.tier] || '成员'} · v{row.revision}
                  </span>
                </button>
              ))}
            </div>
          </section>
          {data.changes?.length > 0 && (
            <section>
              <h3>需求变更</h3>
              {data.changes.map((c) => (
                <p key={c.revision}>
                  v{c.revision} · {c.status}
                </p>
              ))}
            </section>
          )}
          <Usage rows={data.usage} />
        </>
      )}
    </div>
  );
}
export function Worklog({ state }) {
  const data = state.value;
  if (!data)
    return (
      <div className="ct-root">
        <Notice state={state} />
      </div>
    );
  return (
    <div className="ct-root">
      <header className="ct-top">
        <h2>{data.name}</h2>
        <State value={data.status} />
      </header>
      <div className="ct-hint">
        {data.provider} / {data.model} · v{data.revision} · 只读{data.received ? ' · Chief 已接收' : ''}
      </div>
      <section>
        <h3>任务</h3>
        <p className="ct-text">{data.task}</p>
      </section>
      <section className="ct-log">
        <h3>工作记录</h3>
        {data.messages.length === 0 && <p>等待公开工作记录</p>}
        {data.messages.map((m, i) => (
          <article key={i}>
            <small>{m.role}</small>
            <div className="ct-text">{m.text}</div>
          </article>
        ))}
      </section>
      <Usage rows={data.usage} />
    </div>
  );
}
