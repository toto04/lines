import type { ReactNode } from "react";

const P: Record<string, ReactNode> = {
  merge: (
    <>
      <circle cx="6" cy="5" r="2.4" />
      <circle cx="6" cy="19" r="2.4" />
      <circle cx="18" cy="13" r="2.4" />
      <path d="M6 7.4v9.2M6 7.5c.6 3.6 4 5.5 9.4 5.5" />
    </>
  ),
  review: (
    <>
      <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" />
      <circle cx="12" cy="12" r="2.8" />
    </>
  ),
  fix: <path d="M4 7h6l4 10h6M4 17h6l1.3-3.2M14 7h6M17 4l3 3-3 3M17 14l3 3-3 3" />,
  ask: (
    <>
      <circle cx="9" cy="8" r="3.6" />
      <path d="M2.5 20c.6-4 3-6 6.5-6 1.600 0 3 .4 4 1.200M18 12v8M14 16h8" />
    </>
  ),
  decide: <path d="M12 21V3M12 5h7l2.500 2.500L19 10h-7M12 12H5L2.500 14.500 5 17h7" />,
  hand: (
    <path d="M8 12V5.500a1.500 1.500 0 0 1 3 0V11M11 10V4a1.500 1.500 0 0 1 3 0v6.500M14 10.500V6a1.500 1.500 0 0 1 3 0v8c0 4-2 6.500-5.500 6.500-3 0-4.300-1.500-5.500-4l-2-4a1.500 1.500 0 0 1 2.600-1.400L8 13" />
  ),
  agent: (
    <path d="M12 3v3M5 9.500A2.500 2.500 0 0 1 7.500 7h9A2.500 2.500 0 0 1 19 9.500v7a2.500 2.500 0 0 1-2.500 2.500h-9A2.500 2.500 0 0 1 5 16.500zM2.500 12v3M21.500 12v3M9.500 12v2M14.500 12v2" />
  ),
  wait: <path d="M7 3h10M7 21h10M8 3v3.500L12 12l4-5.500V3M8 21v-3.500L12 12l4 5.500V21" />,
  start: <path d="M7 4.500v15l12-7.500z" />,
  stop: (
    <>
      <circle cx="12" cy="12" r="8.500" />
      <path d="M7.500 12h9" />
    </>
  ),
  done: <path d="M4.500 12.500l5 5 10-11" />,
  draft: <path d="M4 20l1-4.500L16 4.500l3.500 3.500L8.500 19z" />,
  find: (
    <>
      <circle cx="10.500" cy="10.500" r="6.500" />
      <path d="M15.500 15.500L21 21" />
    </>
  ),
  out: <path d="M8 16L18 6M9.500 6H18v8.500" />,
  x: <path d="M6 6l12 12M18 6L6 18" />,
  back: <path d="M14.500 5L8 12l6.500 7" />,
  fwd: <path d="M9.500 5L16 12l-6.500 7" />,
  now: <path d="M4 6h3M4 12h3M4 18h3M11 6h9M11 12h9M11 18h9" />,
  plans: (
    <>
      <path d="M3 7h8l5 10h5" />
      <circle cx="6" cy="7" r="2.300" />
      <circle cx="18.500" cy="17" r="2.300" />
    </>
  ),
  time: <path d="M4 4v16h16M8 15v1M12 9v7M16 12v4" />,
  board: <path d="M4 5h4v14H4zM10 5h4v9h-4zM16 5h4v6h-4z" />,
  people: (
    <>
      <circle cx="8.500" cy="8" r="3.300" />
      <path d="M2.500 19c.5-3.700 2.700-5.500 6-5.500s5.500 1.800 6 5.500M15.500 5a3.300 3.300 0 0 1 0 6.200M17.500 14c2.300.7 3.700 2.300 4 5" />
    </>
  ),
  agents: (
    <path d="M12 3v3M5 9.500A2.500 2.500 0 0 1 7.500 7h9A2.500 2.500 0 0 1 19 9.500v7a2.500 2.500 0 0 1-2.500 2.500h-9A2.500 2.500 0 0 1 5 16.500zM2.500 12v3M21.500 12v3M9.500 12v2M14.500 12v2" />
  ),
  send: <path d="M4 12l16-8-5 16-3.500-6.500zM11.500 13.500L20 4" />,
  copy: <path d="M9 9h10v11H9zM5 15V4h10" />,
  note: <path d="M5 4h14v11l-5 5H5zM14 20v-5h5M8.500 8.500h7M8.500 12h4" />,
  warn: <path d="M12 4l9 16H3zM12 10v4.500M12 17.400v.1" />,
  plus: <path d="M12 5v14M5 12h14" />,
  clock: (
    <>
      <circle cx="12" cy="12" r="8.500" />
      <path d="M12 7v5l3.500 2" />
    </>
  ),
};
export const Icon = ({ n, className = "" }: { n: string; className?: string }) => (
  <svg className={`i ${className}`} viewBox="0 0 24 24" aria-hidden="true">
    {P[n]}
  </svg>
);
