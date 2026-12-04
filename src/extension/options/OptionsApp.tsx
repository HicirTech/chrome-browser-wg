import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Dialog from "@mui/material/Dialog";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import { useCallback, useEffect, useState } from "react";

import type { HostStatus } from "../../shared/host-protocol";
import { askBackground, type UiError } from "../shared/messages";
import { TEXT } from "../shared/text";
import { ProblemAlert } from "../ui/ProblemAlert";
import { ProfileDetails } from "./ProfileDetails";

const Section = (props: { readonly title: string; readonly children: React.ReactNode }): React.ReactElement => (
  <Paper variant="outlined" sx={{ p: 2 }}>
    <Stack spacing={1.5}>
      <Typography variant="subtitle1" sx={{ fontWeight: 600 }}>{props.title}</Typography>
      {props.children}
    </Stack>
  </Paper>
);

/** Registration help only when the browser cannot start the host; a host that runs but failed is explained above. */
const hostLine = (status: HostStatus | null, error: UiError | null): string => {
  if (status !== null) {
    return TEXT.hostReady(status.version);
  }

  if (error === null) {
    return TEXT.hostChecking;
  }

  return error.code === "host_missing" || error.code === "host_forbidden" ? TEXT.hostSetup : TEXT.hostUnavailable;
};

export const OptionsApp = (): React.ReactElement => {
  const [status, setStatus] = useState<HostStatus | null>(null);
  const [error, setError] = useState<UiError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Holds key material only until it is imported.
  const [configText, setConfigText] = useState("");
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [busy, setBusy] = useState(false);

  const loadStatus = useCallback(async (): Promise<void> => {
    const response = await askBackground({ type: "hostStatus" });
    setStatus(response.ok ? response.result : null);
    setError(response.ok ? null : response.error);
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const importConfig = async (text: string): Promise<void> => {
    setBusy(true);
    setNotice(null);
    const response = await askBackground({ type: "importProfile", config: text });
    setBusy(false);

    if (!response.ok) {
      setError(response.error);
      return;
    }

    setConfigText("");
    setNotice(TEXT.imported);
    await loadStatus();
  };

  const chooseFile = async (event: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0];
    event.target.value = "";

    if (file !== undefined) {
      await importConfig(await file.text());
    }
  };

  const deleteProfile = async (): Promise<void> => {
    setConfirmingDelete(false);
    setBusy(true);
    const response = await askBackground({ type: "deleteProfile" });
    setBusy(false);
    setError(response.ok ? null : response.error);
    await loadStatus();
  };

  return (
    <Box sx={{ maxWidth: 720, mx: "auto", p: 3 }}>
      <Stack spacing={2}>
        <Box>
          <Typography variant="h6" sx={{ fontWeight: 600 }}>{TEXT.optionsTitle}</Typography>
          <Typography variant="body2" color="text.secondary">{TEXT.optionsIntro}</Typography>
        </Box>

        {error !== null && <ProblemAlert error={error} />}
        {notice !== null && <Alert severity="success">{notice}</Alert>}

        <Section title={TEXT.hostSection}>
          <Typography variant="body2">{hostLine(status, error)}</Typography>
        </Section>

        <Section title={TEXT.profileSection}>
          {status?.profile == null ? (
            <Typography variant="body2" color="text.secondary">{status === null ? TEXT.profileUnknown : TEXT.noProfile}</Typography>
          ) : (
            <>
              <ProfileDetails profile={status.profile} />
              <Box>
                <Button color="error" disabled={busy} onClick={() => setConfirmingDelete(true)}>{TEXT.deleteProfile}</Button>
              </Box>
            </>
          )}
        </Section>

        <Section title={TEXT.importSection}>
          <Box>
            <Button variant="outlined" component="label" disabled={busy || status === null}>
              {TEXT.chooseFile}
              <input hidden type="file" accept=".conf,text/plain" onChange={(event) => void chooseFile(event)} />
            </Button>
          </Box>
          <TextField
            multiline
            minRows={6}
            placeholder={TEXT.pasteHint}
            value={configText}
            disabled={busy || status === null}
            onChange={(event) => setConfigText(event.target.value)}
            slotProps={{ htmlInput: { spellCheck: false, style: { fontFamily: "monospace" } } }}
          />
          <Box>
            <Button variant="contained" disabled={busy || configText.trim() === ""} onClick={() => void importConfig(configText)}>
              {TEXT.importAction}
            </Button>
          </Box>
        </Section>
      </Stack>

      <Dialog open={confirmingDelete} onClose={() => setConfirmingDelete(false)}>
        <DialogContent>
          <Typography variant="body2">{TEXT.confirmDelete}</Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setConfirmingDelete(false)}>{TEXT.cancel}</Button>
          <Button color="error" onClick={() => void deleteProfile()}>{TEXT.confirm}</Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
};
