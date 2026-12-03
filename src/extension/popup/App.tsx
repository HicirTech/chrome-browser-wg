import CloseIcon from "@mui/icons-material/Close";
import SettingsIcon from "@mui/icons-material/Settings";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import Divider from "@mui/material/Divider";
import FormControlLabel from "@mui/material/FormControlLabel";
import IconButton from "@mui/material/IconButton";
import Stack from "@mui/material/Stack";
import Switch from "@mui/material/Switch";
import ToggleButton from "@mui/material/ToggleButton";
import ToggleButtonGroup from "@mui/material/ToggleButtonGroup";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";

import type { RoutingMode } from "../background/routing-state";
import { siteOf } from "../shared/site";
import { TEXT } from "../shared/text";
import { ProblemAlert } from "../ui/ProblemAlert";
import { TunnelDetails, TunnelStatusChip } from "./TunnelStatus";
import { useActiveTab, usePageSites } from "./useActiveTab";
import { usePopupModel } from "./usePopupModel";

const SiteSwitch = (props: {
  readonly site: string;
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly onChange: (enabled: boolean) => void;
}): React.ReactElement => (
  <FormControlLabel
    sx={{ mx: 0, justifyContent: "space-between" }}
    labelPlacement="start"
    label={<Typography variant="body2" sx={{ wordBreak: "break-all" }}>{props.site}</Typography>}
    control={<Switch size="small" checked={props.checked} disabled={props.disabled} onChange={(_event, enabled) => props.onChange(enabled)} />}
  />
);

export const App = (): React.ReactElement => {
  const tab = useActiveTab();
  const site = siteOf(tab?.url);
  const pageSites = usePageSites(tab, site);
  const model = usePopupModel();
  const { state, busy } = model;
  const routed = new Set(state?.routedSites ?? []);
  const isGlobal = state?.mode === "global";
  const problem = model.error ?? state?.hostError ?? null;

  const reloadTab = (): void => {
    if (tab !== null) {
      void chrome.tabs.reload(tab.id);
    }
  };

  const toggleSite = async (target: string, enabled: boolean): Promise<void> => {
    if (tab !== null && (await model.setSite(target, tab.id, enabled)) && target === site) {
      reloadTab();
    }
  };

  const changeMode = async (mode: RoutingMode | null): Promise<void> => {
    if (mode !== null && (await model.setMode(mode))) {
      reloadTab();
    }
  };

  return (
    <Box sx={{ width: 360, p: 1.5 }}>
      <Stack spacing={1.5}>
        <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
          <Typography variant="subtitle1" sx={{ fontWeight: 600, flexGrow: 1 }}>
            {TEXT.appName}
          </Typography>
          <TunnelStatusChip tunnel={state?.tunnel ?? null} />
          <Tooltip title={TEXT.settings}>
            <IconButton size="small" onClick={() => void chrome.runtime.openOptionsPage()}>
              <SettingsIcon fontSize="small" />
            </IconButton>
          </Tooltip>
        </Stack>

        {problem !== null && (
          <ProblemAlert
            error={problem}
            action={
              problem.code === "no_profile" ? (
                <Button size="small" onClick={() => void chrome.runtime.openOptionsPage()}>{TEXT.openSettings}</Button>
              ) : (
                <Button size="small" disabled={busy} onClick={() => void model.reconnect()}>{TEXT.reconnect}</Button>
              )
            }
          />
        )}

        <ToggleButtonGroup
          exclusive
          fullWidth
          size="small"
          value={state?.mode ?? "domains"}
          disabled={busy || state === null}
          onChange={(_event, mode: RoutingMode | null) => void changeMode(mode)}
        >
          <ToggleButton value="domains">{TEXT.modeDomains}</ToggleButton>
          <ToggleButton value="global">{TEXT.modeGlobal}</ToggleButton>
        </ToggleButtonGroup>

        {isGlobal ? (
          <Typography variant="body2" color="text.secondary">{TEXT.modeGlobalHint}</Typography>
        ) : (
          <Stack spacing={0.5}>
            <Typography variant="overline" color="text.secondary">{TEXT.currentSite}</Typography>
            {site === null ? (
              <Typography variant="body2" color="text.secondary">{TEXT.siteNotRoutable}</Typography>
            ) : (
              <>
                <SiteSwitch site={site} checked={routed.has(site)} disabled={busy || state === null} onChange={(enabled) => void toggleSite(site, enabled)} />
                <Typography variant="caption" color="text.secondary">{TEXT.siteRule}</Typography>
              </>
            )}
          </Stack>
        )}

        {!isGlobal && pageSites.length > 0 && (
          <Stack spacing={0.25}>
            <Divider />
            <Typography variant="overline" color="text.secondary">{TEXT.pageSites}</Typography>
            <Typography variant="caption" color="text.secondary">{TEXT.pageSitesHint}</Typography>
            {pageSites.map((other) => (
              <SiteSwitch key={other} site={other} checked={routed.has(other)} disabled={busy} onChange={(enabled) => void toggleSite(other, enabled)} />
            ))}
          </Stack>
        )}

        {!isGlobal && (
          <Stack spacing={0.5}>
            <Divider />
            <Typography variant="overline" color="text.secondary">{TEXT.routedSites}</Typography>
            {routed.size === 0 ? (
              <Typography variant="body2" color="text.secondary">{TEXT.noRoutedSites}</Typography>
            ) : (
              <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.5 }}>
                {[...routed].map((routedSite) => (
                  <Chip
                    key={routedSite}
                    label={routedSite}
                    deleteIcon={<Tooltip title={TEXT.removeSite}><CloseIcon /></Tooltip>}
                    onDelete={busy ? undefined : () => void toggleSite(routedSite, false)}
                  />
                ))}
              </Box>
            )}
          </Stack>
        )}

        <TunnelDetails tunnel={state?.tunnel ?? null} />
      </Stack>
    </Box>
  );
};
