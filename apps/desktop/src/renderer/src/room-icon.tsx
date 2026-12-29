/** @file Biểu tượng dùng chung cho các màn phòng thi. */
const icons = {
  eye: <><path d="M2 12Q12 -3 22 12Q12 27 2 12Z"/><circle cx="12" cy="12" r="3"/></>,
  upload: <path d="M12 16V3m-5 5 5-5 5 5M3 15v5h18v-5"/>,
  download: <path d="M12 3v13m-5-5 5 5 5-5M3 15v5h18v-5"/>,
  monitor: <><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8m-4-4v4"/></>,
  expand: <path d="M3 9V3h6m6 0h6v6M3 15v6h6m6 0h6v-6"/>,
  books: <path d="M4 4h5v16H4zM12 4h4l5 15-4 1z"/>,
  chart: <path d="M4 20v-6m7 6V8m8 12V3"/>,
  send: <path d="M21 3L3 10l7 4 4 7 7-18ZM10 14L21 3" />,
  back: <><path d="M20 12H4m7-7-7 7 7 7"/></>,
  book: <><path d="M12 6c-3-2-6-2-10-2v14c4 0 7 .3 10 2 3-1.7 6-2 10-2V4c-4 0-7 0-10 2v14"/></>,
  hour: <><path d="M5 3h14M5 21h14M7 3v4c0 2 2 3 5 5 3-2 5-3 5-5V3M7 21v-4c0-2 2-3 5-5 3 2 5 3 5 5v4"/></>,
  crown: <><path d="M4 17 2 6l6 5 4-8 4 8 6-5-2 11H4Zm1 4h14"/></>,
  play: <><path d="M7 4.7c0-1 1.1-1.6 1.9-1.1l11 7.3a1.35 1.35 0 0 1 0 2.2l-11 7.3c-.8.5-1.9-.1-1.9-1.1Z"/></>,
  save: <><path d="M5 3h11l5 5v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM7.5 3v6h9V3.5M7.5 21v-7h9v7"/></>,
  menu: <><path d="M3 6h18M3 12h18M3 18h18"/></>,
  exit: <><path d="M10 4H4v16h6 M10 12h11 M17 8l4 4-4 4"/></>,
  rooms: <><rect x="3" y="3" width="7.2" height="7.2" rx="1.7"/><rect x="13.8" y="3" width="7.2" height="7.2" rx="1.7"/><rect x="3" y="13.8" width="7.2" height="7.2" rx="1.7"/><rect x="13.8" y="13.8" width="7.2" height="7.2" rx="1.7"/></>,
  pencil: <><path d="M12.3 4H6a3 3 0 0 0-3 3v11a3 3 0 0 0 3 3h11a3 3 0 0 0 3-3v-6.2"/><path d="m17.6 3.1-9 9-1.1 4.45 4.4-1.1 9-9a2.37 2.37 0 0 0-3.3-3.35Zm-2.15 2.17 3.3 3.3"/></>,
  history: <><path d="M3 10A9.2 9.2 0 1 1 5 18M3 4.7V10h5.25"/><path d="M12 7v5l3 2"/></>,
  down: <><path d="m6 9 6 6 6-6"/></>,
  prev: <><path d="m14.5 6-6 6 6 6"/></>,
  next: <><path d="m9.5 6 6 6-6 6"/></>,
  search: <><circle cx="10.7" cy="10.7" r="7.5"/><path d="m16 16 5 5"/></>,
  x: <><path d="m6 6 12 12M6 18 18 6"/></>,
  plus: <><path d="M5 12h14M12 5v14"/></>,
  minus: <><path d="M5 12h14"/></>,
  refresh: <><path d="M20.5 10a8.7 8.7 0 0 0-15-4l-2 2.5M3.5 4v4.6h4.7M3.5 14a8.7 8.7 0 0 0 15 4l2-2.5m0 4.5v-4.6h-4.7"/></>,
  list: <><path d="M8.5 5.5H21M8.5 12H21M8.5 18.5H21M3.25 5.5H4M3.25 12H4m-.75 6.5H4"/></>,
  file: <><path d="M14.3 2.6H6.7a2.2 2.2 0 0 0-2.2 2.2v14.4a2.2 2.2 0 0 0 2.2 2.2h10.6a2.2 2.2 0 0 0 2.2-2.2V7.8L14.3 2.6ZM14 3v5h5M8.5 12.2h7M8.5 16h5"/></>,
  clock: <><circle cx="12" cy="12" r="9.2"/><path d="M12 6.9v5.3l3.4 2"/></>,
  users: <><path d="M2 20v-1a4.4 4.4 0 0 1 4.45-4.5h5.1A4.4 4.4 0 0 1 16 19v1M16 4a4 4 0 0 1 0 7.6M18.5 15a4.5 4.5 0 0 1 3.5 4.4v.6"/><circle cx="9" cy="7.5" r="3.7"/></>,
  check: <><path d="m4.5 12.2 5 5 10-10"/></>,
  checkCircle: <><circle cx="12" cy="12" r="9.3"/><path d="m8 12 2.6 2.7L16 9.4"/></>,
  info: <><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7.75v.1"/></>,
  offline: <><path d="m2 2 20 20M2.5 8A16 16 0 0 1 6 6.1M10.3 4.8A15.8 15.8 0 0 1 21.5 8M5.5 12A10.6 10.6 0 0 1 10 10M8.5 16a5.8 5.8 0 0 1 7 0M12 19.4v.3M16.6 10.5l1.9 1.5"/></>,
};

export function Icon({ name }: { name: keyof typeof icons }) {
  return <svg className={'icon i-' + name} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{icons[name]}</svg>;
}
