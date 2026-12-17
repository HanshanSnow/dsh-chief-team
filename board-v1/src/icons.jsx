import React from 'react';
const paths = {
  grid: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  review: 'M7 3H4v18h16V3h-3 M8 2h8v4H8z M8 13l3 3 5-6',
  history: 'M3 11a9 9 0 1 1 2 7M3 5v6h5 M12 7v6l4 2',
  reset: 'M4 10a8 8 0 1 1 1 7M4 4v6h6',
  sun: 'M12 1v3m0 16v3M1 12h3m16 0h3M4 4l2 2m12 12 2 2M4 20l2-2M18 6l2-2 M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0',
  moon: 'M20 14A8.5 8.5 0 0 1 10 4a8.5 8.5 0 1 0 10 10Z',
  narrow: 'M2 4h20v16H2zM15 4v16 M11 12H6m3-3 3 3-3 3',
  wide: 'M3 9V3h6M15 3h6v6M3 15v6h6m6 0h6v-6',
  team: 'M4 10V6h6v4zM14 10V6h5v4zM2 20v-4l3-3h4l3 3v4m2-7h4l3 3v4',
  chief: 'M12 2l7 4v7l-7 7-7-7V6z M9 9l3 3 3-3',
  time: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M12 6v6l4 2',
  timer: 'M20 14a8 8 0 1 1-16 0 8 8 0 1 1 16 0M9 2h6m-3 4V2m6 6 2-2M12 10v5',
  down: 'M5 9l7 7 7-7',
  right: 'M9 5l7 7-7 7',
  left: 'M15 5l-7 7 7 7',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  external: 'M5 19 19 5M6 5h13v13',
  close: 'M5 5l14 14M5 19 19 5',
  plus: 'M4 12h16m-8-8v16',
  minus: 'M4 12h16',
  done: 'M4 12l5 5L20 6',
  lock: 'M5 10h14v11H5zm3 0V7a4 4 0 1 1 8 0v3m-4 4v3',
  unlock: 'M5 10h14v11H5zm3 0V7a4 4 0 1 1 8 0m-4 7v3',
  assign: 'M3 6h6l4 5m2 3 3 4h3M3 18h6L18 6h3M17 2l4 4-4 4m0 4 4 4-4 4',
  chip: 'M5 5h14v14H5zM9 9h6v6H9zM9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3',
  code: 'M7 6l-6 6 6 6M17 6l6 6-6 6M15 3 9 21',
  art: 'M4 17l1-4L16 2l5 5-11 11-5 1ZM13 5l5 5M4 22h17',
  settings: 'M2 6h6m4 0h10M2 18h10m4 0h6M8 3h4v6H8zm4 12h4v6h-4z',
  collapse: 'M6 3l6 6 6-6M6 21l6-6 6 6',
  expand: 'M6 9l6-6 6 6M6 15l6 6 6-6',
  play: 'M6 4v16l13-8z',
  file: 'M5 2h9l5 5v15H5zM14 2v6h5M8 12h8m-8 4h7',
  download: 'M12 2v13m-5-5 5 5 5-5M3 15v6h18v-6',
  alert: 'M12 3 2 21h20L12 3Zm0 6v5m0 2v2',
  repeat: 'M3 10V6h17m-4-4 4 4-4 4M21 14v4H4m4-4-4 4 4 4',
  auto: 'M12 2v5m0 10v5M3 12h5m8 0h5M6 6l3 3m6 6 3 3m-12 0 3-3m6-6 3-3',
  layers: 'M2 8l10-5 10 5-10 5zM2 12l10 5 10-5M2 16l10 5 10-5',
  branch: 'M6 4v14h11M6 9h11M17 7h4v4h-4zM17 16h4v4h-4z',
};
export function Icon({ n, size = 17 }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinejoin="miter"
      fill="none"
      aria-hidden="true"
    >
      <path d={paths[n]} />
    </svg>
  );
}
export function Seal() {
  return (
    <svg className="seal" viewBox="0 0 36 36" aria-hidden="true">
      <path fill="var(--ef-signal)" d="M0 0H36V28L28 36H0Z" />
      <path
        fill="var(--ef-on-signal)"
        d="M6 12 17 6h13L19 12zm0 9v-6h12v6zm15 0v-6h9l-5 6zM6 24h19l-5 6H6z"
      />
    </svg>
  );
}
export function Status({ value }) {
  return (
    <span className={'status ' + value}>
      <i>{value === 'done' ? <Icon n="done" size={12} /> : null}</i>
      {{ done: '已完成', running: '进行中', waiting: '待开始', stopping: '交接中' }[value]}
    </span>
  );
}
export function Dial({ tasks }) {
  const n = tasks.length,
    done = tasks.filter((t) => t.status === 'done').length,
    percent = n ? Math.round((100 * done) / n) : 0;
  return (
    <div className="dial" role="img" aria-label={`进度 ${percent}%，已完成 ${done} 项，共 ${n} 项`}>
      <svg viewBox="0 0 150 150" aria-hidden="true">
        <circle cx="75" cy="75" r="49" stroke="var(--ef-rule)" strokeWidth="1" fill="var(--ef-panel)" />
        {Array.from({ length: 100 }, (_, i) => (
          <path
            key={i}
            d={`M75 2v${i % 5 === 0 ? 5 : 2.5}`}
            transform={`rotate(${i * 3.6} 75 75)`}
            stroke="currentColor"
            strokeOpacity={i % 5 === 0 ? '.8' : '.42'}
            strokeWidth={i % 5 === 0 ? 1.5 : 1}
          />
        ))}
        {tasks.map((t, i) => (
          <circle
            key={t.id}
            cx="75"
            cy="75"
            r="59"
            fill="none"
            pathLength="360"
            strokeWidth="11"
            stroke={
              t.status === 'done'
                ? 'var(--ef-ink)'
                : t.status === 'waiting'
                  ? 'var(--ef-chip)'
                  : 'var(--ef-signal)'
            }
            strokeDasharray={`${(360 / n) * 0.94} 360`}
            transform={`rotate(${-90 + ((i + 0.03) * 360) / n} 75 75)`}
          />
        ))}
      </svg>
      <div>
        <b>
          {percent}
          <small>%</small>
        </b>
        <span>任务进度</span>
      </div>
    </div>
  );
}
