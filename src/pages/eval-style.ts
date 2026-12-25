/** The page's own type and layout, over the tokens every page shares. */
export const EVAL_CSS = `
  :root{--tern:color-mix(in srgb,var(--amber) 88%,var(--text))}
  body{font:16px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;overflow-x:clip}
  main{max-width:1160px;margin:auto;padding:18px max(18px,3vw) 48px}main *{min-width:0}
  header{display:flex;align-items:center;justify-content:space-between;gap:16px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:14px}
  header nav{display:flex;gap:18px;align-items:center}header nav a{color:var(--muted);text-decoration:none;padding:12px 0}header nav a:hover{color:var(--bright)}
  a{color:inherit;text-decoration-color:var(--accent);text-underline-offset:3px}a:hover{text-decoration-thickness:2px}summary:focus-visible,select:focus-visible,input:focus-visible{outline:2px solid var(--accent);outline-offset:3px;border-radius:3px}
  h1{color:var(--bright);font-size:clamp(34px,5.6vw,62px);line-height:1.04;font-weight:750;letter-spacing:-.035em;max-width:17em;margin:20px 0 18px;text-wrap:balance}
  h2{color:var(--bright);font-size:25px;line-height:1.15;font-weight:700;letter-spacing:-.02em;text-wrap:balance}
  h3{color:var(--bright);font-size:16px;font-weight:650;line-height:1.35}h3 span{font-weight:400;color:var(--muted)}
  .dek{font-size:clamp(17px,1.7vw,20px);line-height:1.5;max-width:44em;text-wrap:pretty}
  .note,small{color:var(--muted);font-size:14px;line-height:1.5}small{display:block;font-weight:400}.notice{color:var(--amber);margin-top:14px}
  .run{display:flex;align-items:center;gap:10px;margin:44px 0 0;font-size:14px;color:var(--muted)}
  select,input,button:not(.theme-btn){font:inherit;font-size:16px;min-height:44px;color:var(--text);background:var(--panel);border:1px solid var(--line-2);border-radius:8px;padding:8px 12px;max-width:100%}button{cursor:pointer}button:not(.theme-btn):hover{border-color:var(--muted);color:var(--bright)}
  .scores{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,250px),1fr));gap:28px 44px;margin:44px 0 0}
  .score h2{font-size:17px;letter-spacing:0;font-weight:600}.figure{display:flex;align-items:baseline;gap:8px;color:var(--muted)}.figure b{font-size:clamp(56px,7.4vw,88px);line-height:1.08;font-weight:750;letter-spacing:-.05em;color:var(--bright);font-variant-numeric:tabular-nums}
  .score-bar{display:flex;gap:3px;height:12px;margin:8px 0}.score-bar>i{background:var(--line-2);border-radius:3px;overflow:hidden}.score-bar i i{display:block;height:100%;background:var(--c)}
  .score-parts{display:flex;gap:3px;font-size:13px;color:var(--muted)}.score-parts span{white-space:nowrap}.score-parts b{color:var(--text);font-weight:600}
  section{border-top:2px solid var(--bright);margin-top:72px;padding-top:18px;display:grid;grid-template-columns:minmax(0,270px) minmax(0,1fr);gap:24px 56px;align-items:start;scroll-margin-top:12px}
  .lead p{margin-top:12px}
  table{width:100%;border-collapse:collapse;font-size:15px;font-variant-numeric:tabular-nums}th,td{text-align:right;vertical-align:top;font-weight:400;padding:11px 0 11px 16px;border-top:1px solid var(--line)}th:first-child{text-align:left;padding-left:0}td{white-space:nowrap}thead th{border:0;padding-top:0;color:var(--muted);font-size:14px;white-space:nowrap}table+table{margin-top:32px}.again{color:var(--muted)}
  .scroll{overflow-x:auto}
  details>summary{cursor:pointer;min-height:44px;display:flex;align-items:center;gap:9px;color:var(--bright);font-weight:600;list-style:none}summary::-webkit-details-marker{display:none}summary::before{content:"";flex:none;width:7px;height:7px;border:solid var(--accent);border-width:0 2px 2px 0;transform:rotate(-45deg);transition:transform .15s}details[open]>summary::before{transform:rotate(45deg)}
  .pairs{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr));gap:24px 48px;margin-bottom:40px}
  .meter{display:grid;grid-template-columns:1fr auto;gap:5px 12px;margin-top:14px;font-size:15px}.meter b{color:var(--bright);font-weight:650;font-variant-numeric:tabular-nums}.meter>i{grid-column:1/-1;height:8px;border-radius:4px;background:var(--line);overflow:hidden}.meter>i>i{display:block;height:100%;border-radius:4px;background:var(--c)}
  .answer-head,.answers summary{display:grid;grid-template-columns:7px minmax(0,1.05fr) repeat(3,minmax(0,1fr));gap:4px 14px;align-items:center}.answer-head{color:var(--muted);font-size:14px;padding-bottom:10px}.answer-head span:first-child{grid-column:1/3}
  .answers:has(.answer-head>:nth-child(3):last-child) :is(.answer-head,summary){grid-template-columns:7px minmax(0,1.05fr) repeat(2,minmax(0,1fr))}
  .answers details,.uncollected{border-top:1px solid var(--line)}.answers summary{min-height:56px;padding:8px 0;font-weight:400}.answers summary:hover{background:var(--panel)}.q b{font-weight:650;color:var(--bright)}.q small{font-size:13px}.top{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:15px}.top.other{color:var(--muted)}.verdict{display:none}.uncollected{padding:14px 0}
  .lists{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,190px),1fr));gap:28px 24px;padding:8px 0 32px 21px;overflow-wrap:anywhere}.lists ol{list-style:none;margin:6px 0 16px}.lists li{position:relative;padding:4px 0 4px 18px;font-size:15px}.lists li::before,.absent-key::before{content:"";position:absolute;left:0;top:12px;width:8px;height:8px;border-radius:50%;background:var(--muted)}.lists li.absent::before,.absent-key::before{background:none;border:2px solid var(--amber)}.absent-key{position:relative;padding-left:14px;margin-left:3px}.absent-key::before{top:6px}.lists small{font-size:13px}
  .share{display:block}.share b{font-weight:600;color:var(--bright)}.share>i{display:block;height:4px;margin-top:6px;border-radius:2px;background:var(--line)}.share i i{display:block;height:100%;border-radius:2px;background:var(--muted)}.shares{table-layout:fixed}
  .pick{display:flex;gap:10px;align-items:center;font-size:14px;color:var(--muted)}.pick select{flex:0 1 320px}.total{margin:22px 0 10px;color:var(--muted)}.total b{color:var(--bright);font-size:30px;font-weight:700;letter-spacing:-.02em}
  .stack{display:flex;gap:2px;height:44px}.stack i{border-radius:4px;min-width:2px}i.part-outside{background:var(--dim)}i.part-cache{background:var(--amber)}i.part-backend{background:var(--accent)}i.part-workerOther{background:var(--violet)}i.part-unknown{background:repeating-linear-gradient(135deg,var(--line-2) 0 4px,var(--panel) 4px 9px)}
  .parts{display:flex;flex-wrap:wrap;gap:12px 32px;margin:16px 0 12px}.parts dt{color:var(--muted);font-size:14px}.parts dd{color:var(--bright);font-weight:650;font-size:18px;padding-left:18px}.meter+.note{margin-top:20px}.note+.note{margin-top:8px}.raw{overflow-wrap:anywhere}
  .weights td input{width:76px;text-align:right}.weights small{max-width:30em}.sum>*{border-top:2px solid var(--line-2);color:var(--bright);font-weight:700}.actions{display:flex;flex-wrap:wrap;gap:8px 18px;align-items:center;margin-top:16px}
  .method div{padding:0 0 18px}.method dt{font-weight:650;color:var(--bright)}.method dd{max-width:42em}
  footer{display:flex;justify-content:space-between;gap:16px;margin-top:64px;padding-top:16px;border-top:1px solid var(--line);color:var(--muted);font-size:14px}
  @media(max-width:860px){section{grid-template-columns:minmax(0,1fr);margin-top:56px}.lead{max-width:38em}}
  @media(max-width:600px){.run{margin-top:22px}.run select,.pick select{flex:1}.scores{margin-top:32px;gap:26px}.score{display:grid;grid-template-columns:1fr auto;align-items:end}.score>:nth-child(n+3){grid-column:1/-1}.figure b{font-size:46px}.score-parts{font-size:12px}
    th,td{padding-left:10px}thead th{white-space:normal}table{font-size:14px}thead th .swatch{display:block;margin:0 0 4px auto}.weights small{display:none}.weights td input{width:58px;padding:8px}
    .answer-head{display:none}.answers summary,.answers:has(.answer-head) summary{grid-template-columns:7px minmax(0,1fr) auto}.top{display:none}.verdict{display:block;font-size:14px;color:var(--muted)}.lists{padding-left:0}}
`;
