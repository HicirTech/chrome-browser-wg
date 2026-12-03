import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";

import type { ProfileSummary } from "../../shared/host-protocol";
import { TEXT } from "../shared/text";

const keepaliveText = (seconds: number | null): string =>
  seconds === null ? TEXT.keepaliveOff : TEXT.keepaliveSeconds(seconds);

export const ProfileDetails = ({ profile }: { readonly profile: ProfileSummary }): React.ReactElement => {
  const rows: readonly (readonly [label: string, value: string])[] = [
    [TEXT.fieldEndpoint, profile.endpoint],
    [TEXT.fieldAddresses, profile.addresses.join(", ")],
    [TEXT.fieldDns, profile.dns.join(", ")],
    [TEXT.fieldAllowedIps, profile.allowedIps.join(", ")],
    [TEXT.fieldPublicKey, profile.interfacePublicKey],
    [TEXT.fieldPeerPublicKey, profile.peerPublicKey],
    [TEXT.fieldMtu, String(profile.mtu)],
    [TEXT.fieldKeepalive, keepaliveText(profile.persistentKeepaliveSeconds)],
  ];

  return (
    <Box sx={{ display: "grid", gridTemplateColumns: "max-content 1fr", columnGap: 2, rowGap: 0.5 }}>
      {rows.map(([label, value]) => (
        <Box key={label} sx={{ display: "contents" }}>
          <Typography variant="body2" color="text.secondary">{label}</Typography>
          <Typography variant="body2" sx={{ fontFamily: "monospace", wordBreak: "break-all" }}>{value}</Typography>
        </Box>
      ))}
    </Box>
  );
};
