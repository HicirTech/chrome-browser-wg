import Chip from "@mui/material/Chip";
import Typography from "@mui/material/Typography";

import type { TunnelState, TunnelStatus } from "../../shared/host-protocol";
import { formatBytes, TEXT, TUNNEL_STATE_TEXT } from "../shared/text";

const CHIP_COLOUR: Readonly<Record<TunnelState, "default" | "info" | "success" | "error">> = {
  down: "default",
  connecting: "info",
  up: "success",
  failed: "error",
};

export const TunnelStatusChip = ({ tunnel }: { readonly tunnel: TunnelStatus | null }): React.ReactElement => {
  const state = tunnel?.state ?? "down";
  return <Chip label={TUNNEL_STATE_TEXT[state]} color={CHIP_COLOUR[state]} variant="outlined" />;
};

export const TunnelDetails = ({ tunnel }: { readonly tunnel: TunnelStatus | null }): React.ReactElement | null => {
  if (tunnel?.lastHandshakeAt == null) {
    return null;
  }

  const secondsAgo = Math.max(0, Math.round((Date.now() - tunnel.lastHandshakeAt) / 1000));
  return (
    <Typography variant="caption" color="text.secondary">
      {TEXT.lastHandshake(secondsAgo)} · {TEXT.traffic(formatBytes(tunnel.receivedBytes), formatBytes(tunnel.sentBytes))}
    </Typography>
  );
};
