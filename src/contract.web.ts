import { plugin } from "@earendil-works/pi-roam/v1/web";

const statsWeb = plugin("nexus.piroamstats");
export const StatsPane = statsWeb.sidePart<undefined>("stats-pane");
