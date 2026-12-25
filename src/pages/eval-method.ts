import { escHtml as esc } from "../utils";
import { reportProviders, type Report } from "../eval/model";

export function evalMethod(report: Report, home: boolean): string {
  const queries = report.queries?.length ?? new Set(report.observations.map(o => o.q)).size;
  const providers = reportProviders(report).length;
  const passes = queries ? report.expected / (queries * providers) : null;
  const times = passes && Number.isInteger(passes) && passes > 1 ? ` × ${passes} passes` : "";
  return `<section id="method"><div class="lead"><h2>How this is measured</h2><p><a href="https://github.com/zzstoatzz/typeahead/blob/main/docs/evaluation.md">The full method</a></p></div><dl class="method">
    <div><dt>Answers</dt><dd>${queries} ${queries === 1 ? "query" : "queries"}${times} × ${providers} services, up to 10 results each, asked by our collector on ${esc(report.location)}. Success, exact handles and relevance come from these.</dd></div>
    ${home ? `<div><dt>Speed</dt><dd>10 new searches a day, each asked twice, from US home connections run by <a href="https://globalping.io">Globalping</a> volunteers. New and repeated searches count equally, over a week. The clock starts on an open connection and stops at the end of the answer.</dd></div>`
    : `<div><dt>Speed</dt><dd>The full response including network time, from the same place as the answers. Whether an answer was already saved isn’t controlled.</dd></div>`}
    <div><dt>Collection</dt><dd>${report.expected / providers + (home ? 20 : 0)} requests per service daily, one at a time, at least 5 seconds apart. It stops on rate limits. Page views only read saved data.</dd></div>
  </dl></section>`;
}
