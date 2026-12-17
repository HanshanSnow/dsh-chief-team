import React, { useState, useEffect } from 'react';
import { validate, key } from '../host/teams.mjs';
import { Notice } from './panels.jsx';

const id = () =>
  `t-${Array.from(crypto.getRandomValues(new Uint32Array(3)), (n) => n.toString(36)).join('-')}`;
const blank = () => ({
  provider: '',
  model: '',
  network: 'host',
  pool: '',
  rpm: null,
  tpm: null,
  concurrent: null,
  rpd: null,
});
const newMember = () => ({ ...blank(), tier: 'standard', cost: 'balanced', capability: '' });
const newTeam = () => ({ id: id(), name: '', enabled: true, chief: blank(), members: [newMember()] });
const tiers = { flagship: '旗舰级', standard: '标准级', light: '轻量级' },
  costs = { economy: '成本优先', balanced: '均衡', quality: '质量优先' };
const options = (dict) =>
  Object.entries(dict).map(([k, v]) => (
    <option key={k} value={k}>
      {v}
    </option>
  ));
function Model({ entry, update, config, number, remove }) {
  const { models, allowed } = config;
  const target = key(entry),
    available = models.some((m) => key(m) === target);
  const choose = (event) => {
    const m = models.find((m) => key(m) === event.target.value);
    if (!m) return;
    const route = config.teams
      .flatMap((t) => [
        t.chief,
        ...t.members,
        ...(t.review?.roles ?? []).map((r) => r.route).filter(Boolean),
      ])
      .find((r) => key(r) === key(m));
    const base = route
      ? Object.fromEntries(Object.keys(blank()).map((k) => [k, route[k]]))
      : {
          ...blank(),
          model: m.model,
          provider: m.provider,
          network: m.provider === 'google' ? 'isolated' : 'host',
        };
    update(base);
  };
  const limits = {
    rpm: 'RPM',
    tpm: 'TPM',
    concurrent: '并发上限',
    ...(entry.provider === 'google' ? { rpd: '每日请求数' } : {}),
  };
  return (
    <section className="ct-form">
      <header>
        <h3>{number ? `工作模型 ${number}` : 'Chief · 主管'}</h3>
        {remove && <button onClick={remove}>移除</button>}
      </header>
      <label>
        {number ? '工作模型' : '主管模型'}
        <select
          aria-label={number ? '工作模型' : '主管模型'}
          value={entry.model ? target : ''}
          onChange={choose}
        >
          <option value="" disabled>
            请选择提供方和模型
          </option>
          {!available && entry.model && (
            <option value={target} disabled>
              {entry.provider} / {entry.model}（目录不可用）
            </option>
          )}
          {models.map((m) => (
            <option value={key(m)} key={key(m)}>
              {m.provider} / {m.model}
            </option>
          ))}
        </select>
      </label>
      {number && entry.model && (
        <div className="ct-hint">
          {allowed.some((r) => key(r) === target)
            ? '已获 DSH 子代理授权'
            : '未授权 · 请在 DSH 允许该模型后重新打开设置'}
        </div>
      )}
      {number && (
        <>
          <div className="ct-grid">
            <label>
              档位
              <select value={entry.tier} onChange={(e) => update({ tier: e.target.value })}>
                {options(tiers)}
              </select>
            </label>
            <label>
              成本偏好
              <select value={entry.cost} onChange={(e) => update({ cost: e.target.value })}>
                {options(costs)}
              </select>
            </label>
          </div>
          <label>
            能力说明 · 供 Chief 派工
            <textarea
              rows={3}
              value={entry.capability}
              maxLength={1200}
              onChange={(e) => update({ capability: e.target.value })}
              placeholder="例如：擅长代码审查、定位竞态条件，适合独立复核。"
            />
          </label>
        </>
      )}
      {entry.provider === 'google' && (
        <div className="ct-alert">
          {!number
            ? 'Gemini 可执行文本工作或文本审核，暂不能担任 Chief。'
            : config.isolated
              ? '已配置独立线路，实际可用性将在请求时核验。'
              : 'Gemini 独立代理未就绪，已阻止请求。不会自动改为直连。'}
        </div>
      )}
      <details>
        <summary>额度与并发{entry.pool ? ' · ' + entry.pool : ''}</summary>
        <label>
          共享额度组
          <input
            maxLength="80"
            value={entry.pool}
            placeholder="留空按真实模型共享"
            onChange={(e) => update({ pool: e.target.value })}
          />
        </label>
        <div className="ct-grid">
          {Object.entries(limits).map(([k, label]) => (
            <label key={k}>
              {label}
              <input
                type="number"
                min="1"
                step="1"
                value={entry[k] ?? ''}
                placeholder="不限"
                onChange={(e) => update({ [k]: e.target.value === '' ? null : Number(e.target.value) })}
              />
            </label>
          ))}
        </div>
        <small>同一额度组须使用相同限制。Google 按项目和模型分组，只计输入 TPM。</small>
      </details>
    </section>
  );
}
export function Editor({ parent, request, exit }) {
  const [config, set] = useState(null),
    [index, select] = useState(0),
    [error, report] = useState(''),
    [saving, lock] = useState(false);
  const [confirm, ask] = useState('');
  useEffect(() => {
    const ctrl = new AbortController();
    request('config', { parent }, ctrl.signal).then(
      (data) => {
        if (!ctrl.signal.aborted) set(data.teams.length ? data : { ...data, teams: [newTeam()] });
      },
      (e) => {
        if (!ctrl.signal.aborted) report(e.message);
      },
    );
    return () => ctrl.abort();
  }, [parent]);
  const save = async () => {
    ask('');
    report('');
    lock(true);
    try {
      const teams = validate(config.teams);
      await request('save', { parent, revision: config.revision, teams });
      exit();
    } catch (e) {
      report(e.message);
      lock(false);
    }
  };
  const top = (
    <header className="ct-top">
      <h2>管理团队</h2>
      <button disabled={saving} onClick={exit}>
        放弃并返回
      </button>
    </header>
  );
  if (!config)
    return (
      <div className="ct-root">
        {top}
        <Notice state={{ error }} />
      </div>
    );
  const { teams } = config,
    t = teams[index];
  const change = (next, i = index) => {
    set({ ...config, teams: next });
    ask('');
    report('');
    select(i);
  };
  const update = (fields) => change(teams.map((row, i) => (i === index ? { ...row, ...fields } : row)));
  const members = (next) => update({ members: next });
  const add = (team) => change([...teams, team], teams.length);
  return (
    <div className="ct-root ct-edit">
      {top}
      <fieldset disabled={saving}>
        <label>
          当前团队
          <select value={index} onChange={(e) => change(teams, Number(e.target.value))}>
            {teams.map((team, i) => (
              <option key={team.id} value={i}>
                {team.name || '未命名团队'}
                {!team.enabled ? ' · 已停用' : ''}
              </option>
            ))}
          </select>
        </label>
        <div className="ct-options">
          <button disabled={teams.length >= 32} onClick={() => add(newTeam())}>
            新建
          </button>
          {t && (
            <>
              <button
                disabled={teams.length >= 32}
                onClick={() => add({ ...structuredClone(t), id: id(), name: t.name + ' 副本' })}
              >
                复制
              </button>
              <button
                className="ct-error"
                onClick={() =>
                  confirm === t.id
                    ? change(
                        teams.filter((row) => row !== t),
                        Math.max(0, index - 1),
                      )
                    : ask(t.id)
                }
              >
                {confirm === t.id ? '确认删除' : '删除'}
              </button>
            </>
          )}
        </div>
        {!config.models.length && <p className="ct-alert">没有已注册的模型，请先在 DSH 配置提供方。</p>}
        {t && (
          <div key={t.id}>
            <div className="ct-form">
              <label>
                团队名称
                <input
                  maxLength="60"
                  placeholder="例如：产品研发组"
                  value={t.name}
                  onChange={(e) => update({ name: e.target.value })}
                />
              </label>
              <label className="ct-check">
                <input
                  type="checkbox"
                  checked={t.enabled}
                  onChange={(e) => update({ enabled: e.target.checked })}
                />
                在模型列表中启用
              </label>
            </div>
            <Model
              entry={t.chief}
              config={config}
              update={(fields) => update({ chief: { ...t.chief, ...fields } })}
            />
            {t.members.map((m, i) => (
              <Model
                key={i}
                entry={m}
                config={config}
                number={i + 1}
                remove={
                  t.members.length > 1 ? () => members(t.members.filter((_, j) => j !== i)) : undefined
                }
                update={(fields) =>
                  members(t.members.map((row, j) => (j === i ? { ...row, ...fields } : row)))
                }
              />
            ))}
            <button
              disabled={t.members.length >= 24}
              onClick={() => members([...t.members, newMember()])}
            >
              ＋ 添加工作模型
            </button>
            <ReviewEditor key={t.id} config={config} team={t} update={update} />
          </div>
        )}
        <p>仅保存团队编排，不修改 DSH 授权。能力说明会交给 Chief，请勿填写密钥或订阅链接。</p>
      </fieldset>
      <footer className="ct-footer">
        {error && (
          <div role="alert" className="ct-error">
            {error}
          </div>
        )}
        <header>
          <small>{teams.length} 支团队</small>
          <button disabled={saving} className="ct-primary" onClick={save}>
            {saving ? '正在保存…' : '保存全部'}
          </button>
        </header>
      </footer>
    </div>
  );
}
const presets = {
  美术审核: '检查视觉层级、字体、色彩与间距。缺少可见图像或视觉证据时请明确退回。',
  技术审核: '检查正确性、兼容性、错误处理和回归测试。列出待修复问题及验证方式。',
  交互审核: '检查使用路径、触控与键盘操作、焦点顺序及异常状态。',
  内容审核: '检查事实依据、用语、结构与原始要求是否一致。',
  测试验收: '逐条核对验收标准及可复现的测试证据。',
  自定义: '',
};
function ReviewEditor({ team, config, update }) {
  const policy = team.review ?? { enabled: false, limit: 3, roles: [] };
  const set = (patch) => update({ review: { ...policy, ...patch } });
  const add = () => {
    const name =
      ['美术审核', '技术审核'].find((n) => !policy.roles.some((r) => r.name === n)) ?? '自定义';
    set({
      enabled: true,
      roles: [
        ...policy.roles,
        { id: id(), name: name === '自定义' ? '' : name, desc: presets[name], route: null },
      ],
    });
  };
  return (
    <section className="ct-review">
      <header>
        <h3>审核与迭代</h3>
        <small>{policy.roles.length} / 12</small>
      </header>
      <label className="ct-check">
        <input
          type="checkbox"
          checked={policy.enabled}
          onChange={(e) => {
            if (e.target.checked && !policy.roles.length) add();
            else set({ enabled: e.target.checked });
          }}
        />
        开启自动迭代
      </label>
      <p>
        初审不占修改次数。每次修改都重新全审，到限交付最新版并暂停。每个审核角色都会产生独立的模型调用。
      </p>
      {policy.enabled && (
        <label>
          自动修改上限
          <input
            aria-label="自动修改上限"
            type="number"
            min="1"
            max="99"
            value={policy.limit}
            onChange={(e) => set({ limit: e.target.value === '' ? '' : Number(e.target.value) })}
          />
        </label>
      )}
      {policy.roles.map((role, i) => {
        const edit = (patch) =>
          set({ roles: policy.roles.map((r, j) => (i === j ? { ...r, ...patch } : r)) });
        const preset = role.custom || !Object.hasOwn(presets, role.name) ? '自定义' : role.name;
        const shared =
          role.route && [team.chief, ...team.members].find((m) => key(m) === key(role.route));
        const pick = (e) => {
          const choice = e.target.value;
          if (!choice) return edit({ route: null });
          const model = config.models.find((m) => key(m) === choice);
          if (!model) return;
          const existing = config.teams
            .flatMap((t) => [
              t.chief,
              ...t.members,
              ...(t.review?.roles ?? []).map((r) => r.route).filter(Boolean),
            ])
            .find((m) => key(m) === choice);
          edit({
            route: existing
              ? Object.fromEntries(Object.keys(blank()).map((k) => [k, existing[k]]))
              : {
                  ...blank(),
                  model: model.model,
                  provider: model.provider,
                  network: model.provider === 'google' ? 'isolated' : 'host',
                },
          });
        };
        return (
          <section key={role.id} className="ct-form">
            <header>
              <span className="ct-review-num">REVIEW {String(i + 1).padStart(2, '0')}</span>
              <button
                className="ct-error"
                onClick={() => set({ roles: policy.roles.filter((_, j) => j !== i) })}
              >
                移除审核角色
              </button>
            </header>
            <label>
              审核职责
              <select
                value={preset}
                onChange={(e) => {
                  const n = e.target.value;
                  edit({ name: n === '自定义' ? '' : n, desc: presets[n], custom: n === '自定义' });
                }}
              >
                {Object.keys(presets).map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </select>
            </label>
            {preset === '自定义' && (
              <label>
                自定义职责
                <input
                  maxLength={48}
                  value={role.name}
                  onChange={(e) => edit({ name: e.target.value })}
                />
              </label>
            )}
            <label>
              审核说明
              <textarea
                rows={3}
                maxLength={800}
                value={role.desc}
                onChange={(e) => edit({ desc: e.target.value })}
              />
            </label>
            <label>
              审核模型
              <select aria-label="审核模型" value={role.route ? key(role.route) : ''} onChange={pick}>
                <option value="">由 Chief 按描述分配</option>
                {role.route && !config.models.some((m) => key(m) === key(role.route)) && (
                  <option disabled value={key(role.route)}>
                    {role.route.model}（目录不可用）
                  </option>
                )}
                {config.models.map((m) => (
                  <option key={key(m)} value={key(m)}>
                    {m.provider} / {m.model}
                  </option>
                ))}
              </select>
            </label>
            <label className="ct-check">
              <input
                type="checkbox"
                checked={!!role.images}
                onChange={(e) => edit({ images: e.target.checked })}
              />
              要求图片证据并允许发送给该审核模型
            </label>
            {role.images && (
              <small>
                仅限本计划中 DSH 工具返回的图片，最多 4 张；不读取本机路径。需宿主视觉模型，Gemini
                专用线路暂不支持。
              </small>
            )}
            <small className="ct-hint">
              {!role.route
                ? 'Chief 从本团队已授权的工作模型中选择。'
                : !config.allowed.some((m) => key(m) === key(role.route))
                  ? '审核模型未授权，请在 DSH 允许后重新打开设置。'
                  : role.route.provider === 'google' && !config.isolated
                    ? 'Gemini 专用线路未就绪。'
                    : shared
                      ? '与同一模型共享额度。'
                      : '独立审核模型，不加入工作模型名单。'}
            </small>
            {role.route && !shared && (
              <details>
                <summary>审核模型额度与并发</summary>
                <label>
                  共享额度组
                  <input
                    maxLength={80}
                    value={role.route.pool}
                    onChange={(e) => edit({ route: { ...role.route, pool: e.target.value } })}
                  />
                </label>
                <div className="ct-grid">
                  {Object.entries({
                    rpm: 'RPM',
                    tpm: 'TPM',
                    concurrent: '并发上限',
                    ...(role.route.provider === 'google' ? { rpd: '每日请求数' } : {}),
                  }).map(([k, title]) => (
                    <label key={k}>
                      {title}
                      <input
                        type="number"
                        min="1"
                        value={role.route[k] ?? ''}
                        onChange={(e) =>
                          edit({
                            route: {
                              ...role.route,
                              [k]: e.target.value === '' ? null : Number(e.target.value),
                            },
                          })
                        }
                      />
                    </label>
                  ))}
                </div>
              </details>
            )}
          </section>
        );
      })}
      <button disabled={policy.roles.length >= 12} onClick={add}>
        ＋ 添加审核角色
      </button>
    </section>
  );
}
