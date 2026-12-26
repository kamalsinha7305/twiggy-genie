/** A steel thali seen from above, lit from the top left. */
const BOWLS: [number, number, string, string, string][] = [
  [98, 118, '#e2601f', '#f2883f', 'M-13-4q8-8 17 0t9 9'], [166, 74, '#f1b51c', '#ffd95e', 'M-12 2q8-9 15-3t10-3'],
  [246, 74, '#3f7d2c', '#65a546', 'M-13 0q6 7 13 2t13 3'], [314, 118, '#fffaf0', '#ffffff', 'M-12-3q9 5 13 0t12 4'],
];
export const Thali = () => (
  <svg className="thali" viewBox="0 0 412 400" role="img" aria-label="A thali with four curries, rice, a puri and a wedge of lime">
    <defs>
      <linearGradient id="steel" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#fbfdfc" /><stop offset="1" stopColor="#a9b8b2" /></linearGradient>
      <linearGradient id="inner" x1="1" y1="1" x2="0" y2="0"><stop offset="0" stopColor="#f3f7f5" /><stop offset="1" stopColor="#c3cfca" /></linearGradient>
      <radialGradient id="puri" cx=".38" cy=".34" r=".75"><stop offset="0" stopColor="#ffdf94" /><stop offset="1" stopColor="#dd8f2b" /></radialGradient>
    </defs>
    <ellipse cx="216" cy="214" rx="186" ry="184" fill="#07301f" opacity=".55" />
    <circle cx="206" cy="198" r="188" fill="url(#steel)" />
    <circle cx="206" cy="198" r="170" fill="url(#inner)" />
    {BOWLS.map(([x, y, deep, light, swirl]) => (
      <g key={x} transform={`translate(${x} ${y})`}>
        <circle cx="5" cy="6" r="42" fill="#82938c" opacity=".6" />
        <circle r="42" fill="url(#steel)" />
        <circle r="34" fill={deep} />
        <path d="M-34 0a34 34 0 0 1 56-26a46 46 0 0 0-56 26Z" fill="#000" opacity=".12" />
        <path d={swirl} fill="none" stroke={light} strokeWidth="6" strokeLinecap="round" />
        <circle cx="12" cy="-13" r="3.500" fill={light} /><circle cx="-15" cy="14" r="2.500" fill={light} />
      </g>
    ))}
    <g transform="translate(150 236)">
      <path d="M-66 18q-6-52 48-62t84 28q16 44-34 62t-98-28Z" fill="#8b9b95" opacity=".5" transform="translate(6 7)" />
      <path d="M-66 18q-6-52 48-62t84 28q16 44-34 62t-98-28Z" fill="#fff" />
      <path d="M-66 18q32 34 80 22t54-52q14 44-36 58t-98-28Z" fill="#e6e9e2" />
      {[[-38, -8], [-20, -26], [2, -30], [-8, -6], [18, -12], [38, -4], [-28, 12], [6, 14], [30, 14], [-50, 8]].map(([x, y], i) => (
        <rect key={i} x={x} y={y} width="13" height="4" rx="2" fill={i % 4 ? '#d8ddd2' : '#f1b51c'} transform={`rotate(${i * 37} ${x} ${y})`} />
      ))}
    </g>
    <g transform="translate(276 244)">
      <circle cx="6" cy="8" r="54" fill="#82938c" opacity=".5" />
      <circle r="54" fill="url(#puri)" />
      <path d="M-30-18q14-18 34-14M8 26q18-2 26-18M-26 20q8 10 20 8" fill="none" stroke="#b9691a" strokeWidth="4" strokeLinecap="round" opacity=".55" />
    </g>
    <g transform="translate(206 328) rotate(-18)">
      <path d="M-26 0a26 26 0 0 0 52 0Z" fill="#3f8f3a" /><path d="M-20 0a20 20 0 0 0 40 0Z" fill="#dff29a" />
      <path d="M0 0v19M0 0l-14 13M0 0l14 13" stroke="#a9cf5d" strokeWidth="2.500" />
    </g>
  </svg>
);
