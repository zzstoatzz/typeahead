import type { RouteBucket } from "./search-route";
import type { RouteAuthority } from "./route-authority";

export interface SearchTransportEnv {
  SEARCH_CONTROL: RouteBucket;
  /** absent in isolated harnesses, where each isolate reads R2 itself */
  ROUTE_AUTHORITY?: DurableObjectNamespace<RouteAuthority>;
}
