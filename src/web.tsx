import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { DescriptionIcon, appView } from "@earendil-works/pi-roam/v1/web";
import { SessionParts, sidePart } from "@earendil-works/pi-roam/v1/web/transcript";
import { StatsApp, StatsSide } from "./view.tsx";
import { StatsApp as StatsAppId } from "./contract.ts";
import { StatsPane } from "./contract.web.ts";
import { messages } from "./messages.ts";

export default defineFacet((_host, self) => {
  // Keep the global app entry for cross-session analysis, and expose the same dashboard from a session's pane menu.
  // The pane is the reliable in-context entry point; the app remains available from Switch app.
  appView(self, { id: StatsAppId, title: messages.message("app"), icon: DescriptionIcon, component: StatsApp });
  self.contribute(SessionParts, [sidePart({    token: StatsPane,
    title: messages.message("app"),
    icon: DescriptionIcon,
    component: StatsSide,
    placement: "beside",
    opens: "menu",
    tabs: "one",
    keepMounted: true,
  })]);
  self.contribute(Translations, messages.translations);
});
