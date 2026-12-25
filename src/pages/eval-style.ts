/** /stats' type, cards and controls, for the parts /eval has. */
export const EVAL_CSS = `
    :root, :root[data-theme] { --dim: var(--muted); --tern: color-mix(in srgb, var(--amber) 85%, var(--text)); }
    body { display: flex; justify-content: center;
           padding: calc(1.5rem + env(safe-area-inset-top)) 1rem calc(2rem + env(safe-area-inset-bottom)); }
    .container { max-width: 620px; width: 100%; min-width: 0; }
    .header { display: flex; align-items: center; justify-content: space-between; gap: 0.4rem; margin-bottom: 0.4rem; }
    h1 { white-space: nowrap; font-size: 1.1rem; font-weight: 400; color: var(--muted); }
    .subtitle { font-size: 0.8rem; color: var(--dim); margin-bottom: 1.5rem; }
    .typeahead { --c: var(--accent); } .bluesky { --c: var(--blue); } .tern { --c: var(--tern); } .between { --c: var(--muted); }
    .ldot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; background: var(--c); margin-right: 0.45rem; }

    .card { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 1rem; margin-bottom: 1.25rem; }
    .card-head { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 0.5rem; margin-bottom: 0.7rem; }
    h2 { font-size: 0.75rem; font-weight: 400; color: var(--muted); } h2 span { font-size: 0.65rem; margin-left: 0.35rem; }
    h3 { font-size: 0.7rem; font-weight: 400; color: var(--muted); margin: 1.1rem 0 0.4rem; }
    .notice { font-size: 0.7rem; color: var(--amber); margin-top: 0.6rem; } .dim { font-size: 0.65rem; color: var(--muted); } small { font-size: 0.65rem; color: var(--muted); }
    .range-btns { display: inline-flex; border: 1px solid var(--line); border-radius: 7px; padding: 2px; }
    .range-btns button { background: transparent; border: 1px solid transparent; color: var(--muted); padding: 0.25rem 0.5rem; font: inherit; font-size: 0.65rem; line-height: 1.6; cursor: pointer; border-radius: 6px; min-height: 34px; }
    .range-btns button.active { background: var(--panel-2); color: var(--text); border-color: var(--line-2); }

    /* the select lies over its own label: iOS zooms the page into any control under 16px */
    .picker { position: relative; font-size: 0.7rem; color: var(--muted); }
    .picker span { display: inline-flex; white-space: nowrap; align-items: center; gap: 0.4rem; min-height: 34px; padding: 0 0.6rem; border: 1px solid var(--line); border-radius: 6px; }
    .picker em { font-style: normal; } .picker select { position: absolute; inset: 0; width: 100%; opacity: 0; font-size: 16px; cursor: pointer; } .picker:focus-within span { outline: 2px solid var(--accent); outline-offset: 2px; }

    .score { display: grid; grid-template-columns: 6.4rem 1fr 3.2rem; align-items: center; gap: 0.6rem; min-height: 36px; font-size: 0.75rem; }
    .score b { font-size: 1.15rem; font-weight: 400; text-align: right; font-variant-numeric: tabular-nums; }
    .bar { height: 8px; border-radius: 4px; background: var(--line); overflow: hidden; } .bar i { display: block; height: 100%; border-radius: 4px; background: var(--c); }

    .lane { display: grid; grid-template-columns: 6.4rem minmax(0, 1fr) 4.6rem; gap: 0.6rem; align-items: center; height: 44px; font-size: 0.75rem; }
    .lane-plot { position: relative; height: 100%; border-bottom: 1px solid var(--line); isolation: isolate; }
    .lane-value { text-align: right; font-size: 1.15rem; line-height: 1.2; white-space: nowrap; font-variant-numeric: tabular-nums; } .lane-value em { display: block; font-style: normal; font-size: 0.6rem; color: var(--red); }
    .tick { position: absolute; inset-block: 0; border-left: 1px solid var(--line); }
    .mark { position: absolute; top: calc(50% + var(--row) * 6px); width: 8px; height: 8px; margin: -4px 0 0 -4px; border-radius: 50%; background: var(--c); box-shadow: 0 0 0 1px var(--panel); }
    .mark::after { content: ""; position: absolute; inset: -5px; z-index: -1; } .mark.faint { background: color-mix(in srgb, var(--c) 42%, var(--panel)); }
    .median { position: absolute; inset-block: 4px; width: 2px; margin-left: -1px; background: var(--bright); box-shadow: 0 0 0 1px var(--panel); pointer-events: none; }
    .lane.axis { height: 18px; font-size: 0.65rem; color: var(--muted); } .axis .lane-plot { grid-column: 2; border: 0; } .axis .lane-plot span { position: absolute; top: 2px; transform: translateX(-50%); } .axis .lane-plot .end { transform: translateX(-80%); }
    .legend.key { font-size: 0.65rem; margin-top: 0.7rem; --c: var(--muted); } .key .faint { background: color-mix(in srgb, var(--c) 42%, var(--panel)); } .median-key { display: inline-block; width: 2px; height: 10px; margin-right: 0.45rem; vertical-align: -1px; background: var(--bright); }

    .plot { position: relative; height: 128px; margin: 1.1rem 0 0 2.4rem; } .rule { position: absolute; inset-inline: 0; border-top: 1px solid var(--line); font-style: normal; } .rule span { position: absolute; right: calc(100% + 0.5rem); transform: translateY(-50%); font-size: 0.65rem; color: var(--muted); }
    #speed .plot { height: 121px; }
    .plot-area { position: absolute; inset: 0; } .plot svg { width: 100%; height: 100%; overflow: visible; } .plot polyline { fill: none; stroke: var(--c); stroke-width: 1.5; stroke-linejoin: round; vector-effect: non-scaling-stroke; } polyline.between { stroke-dasharray: 3 3; }
    .band { position: absolute; inset-block: 0; } .band:hover::before { content: ""; position: absolute; inset-block: 0; left: var(--at); border-left: 1px solid var(--line-2); }
    .plot-days { display: flex; justify-content: space-between; margin: 0.4rem 0 0 2.4rem; font-size: 0.65rem; color: var(--muted); } .legend { display: flex; flex-wrap: wrap; gap: 0.2rem 1.2rem; margin-top: 0.6rem; font-size: 0.7rem; color: var(--muted); } .legend .ldot { margin-right: 0.35rem; }
    .readout { position: fixed; z-index: 50; pointer-events: none; white-space: pre-line; max-width: 90vw; background: var(--tip-bg); border: 1px solid var(--line-2); border-radius: 8px; padding: 0.5rem 0.7rem; font-size: 0.72rem; box-shadow: 0 4px 12px rgba(0,0,0,0.35); }

    .folds { padding: 0 1rem; } .fold + .fold { border-top: 1px solid var(--line); }
    summary { cursor: pointer; list-style: none; } summary::-webkit-details-marker { display: none; } summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    .fold > summary { display: flex; align-items: center; gap: 0.6rem; min-height: 46px; font-size: 0.75rem; } .fold > summary span { margin-left: auto; color: var(--muted); font-size: 0.7rem; font-variant-numeric: tabular-nums; }
    .fold > summary svg { width: 10px; height: 10px; flex: none; color: var(--muted); transition: transform 0.15s; } .fold[open] > summary svg { transform: rotate(180deg); }
    .fold > div { padding: 0.2rem 0 1rem; }
    table { width: 100%; border-collapse: collapse; font-size: 0.7rem; font-variant-numeric: tabular-nums; } table + table { margin-top: 1.2rem; } table + .more { margin-top: 0.2rem; } .more + table { margin-top: 0.3rem; }
    .by-service { table-layout: fixed; } .by-service thead th { padding-left: 0; } .by-service th:nth-child(2) { width: 4.6rem; } .by-service th:nth-child(3) { width: 3.9rem; } .by-service th:nth-child(4) { width: 3.7rem; }
    th, td { font-weight: 400; text-align: right; padding: 0.4rem 0 0.4rem 0.6rem; border-top: 1px solid var(--line); white-space: nowrap; } th:first-child { text-align: left; padding-left: 0; color: var(--muted); white-space: normal; overflow-wrap: anywhere; }
    thead th { border: 0; color: var(--muted); font-size: 0.65rem; } thead .ldot { width: 6px; height: 6px; margin-right: 0.3rem; } a { color: inherit; text-decoration-color: var(--line-2); text-underline-offset: 3px; } a:hover { color: var(--bright); }
    .more summary { font-size: 0.7rem; color: var(--muted); min-height: 44px; display: flex; align-items: center; text-decoration: underline; text-underline-offset: 3px; }
    .query { font-size: 0.72rem; border-top: 1px solid var(--line); } .query:first-child { border: 0; } .query summary, p.query { display: flex; align-items: center; min-height: 40px; } .query summary span, p.query span { margin-left: auto; font-size: 0.65rem; color: var(--muted); } .query .ldot { width: 6px; height: 6px; margin-right: 0.35rem; } .query i { font-style: normal; margin-left: 0.9rem; } .list-head { display: flex; justify-content: space-between; font-size: 0.65rem; color: var(--muted); padding-bottom: 0.3rem; } .absent-key { margin: -0.5rem 0 1rem; } .query summary:hover { color: var(--bright); }
    .places { margin-bottom: 1rem; } .places th, .places td { border: 0; padding-block: 0.2rem; } .places tbody th { color: var(--text); } .places td { width: 2.2rem; color: var(--muted); } .places a { text-decoration: none; } .places .absent a { color: var(--amber); }
    .weights button { font: inherit; font-size: 0.7rem; min-height: 40px; padding: 0 0.8rem; color: var(--text); background: var(--panel-2); border: 1px solid var(--line); border-radius: 6px; cursor: pointer; } #timing .picker span { display: flex; justify-content: space-between; color: var(--text); min-height: 40px; }
    .stack { display: flex; gap: 2px; height: 16px; margin: 0.9rem 0 0.5rem; } .stack i { border-radius: 3px; min-width: 2px; } .part-outside { --c: var(--line-2); } .part-cache { --c: var(--amber); } .part-backend { --c: var(--accent); } .part-workerOther { --c: var(--violet); } .part-unknown { --c: var(--faint); } .stack i { background: var(--c); }
    .raw { font-size: 0.65rem; color: var(--muted); overflow-wrap: anywhere; } .raw, .fold > div > .dim { margin-top: 0.8rem; }
    .weights input { width: 3.6rem; font: inherit; font-size: 16px; text-align: right; color: var(--text); background: var(--panel-2); border: 1px solid var(--line); border-radius: 6px; padding: 0.3rem; } .weights td { vertical-align: middle; } .actions { display: flex; align-items: center; justify-content: flex-end; gap: 1rem; margin-top: 0.8rem; font-size: 0.7rem; }
    .method p { font-size: 0.7rem; color: var(--muted); padding: 0.25rem 0; } .method b { font-weight: 400; color: var(--text); }

    footer { padding-top: 1.5rem; border-top: 1px solid var(--line); font-size: 0.7rem; color: var(--dim); text-align: center; } footer a { color: var(--dim); text-decoration: none; padding: 0.35rem 0.15rem; } footer .theme-btn { margin-left: 0.4rem; }
    @media (max-width: 520px) {
      .score { grid-template-columns: 5.6rem minmax(0, 1fr) 3rem; }
      .card-head .range-btns { flex: 1 1 100%; } .range-btns button { flex: 1; min-height: 44px; }
      .lane { grid-template: 24px 38px / minmax(0, 1fr) auto; gap: 0; height: auto; margin-top: 0.5rem; } .lane-plot { grid-area: 2 / 1 / 3 / 3; margin-inline: 4px; } .lane-value em { display: inline; margin-left: 0.4rem; }
      #speed .plot { height: 191px; }
      .lane.axis { grid-template: 18px / 1fr; margin: 0; } .axis .lane-plot { grid-area: 1 / 1; } 
    }
    @media (max-width: 359px) { .picker em { display: none; } }
`;
