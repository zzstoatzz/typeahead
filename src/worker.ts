/** The public Worker as deployed. The object is exported here and not in
 *  index.ts because it extends a class only workerd has, and `bun test`
 *  imports index.ts. */
export { default } from "./index";
export { RouteAuthority } from "./transport/route-authority";
