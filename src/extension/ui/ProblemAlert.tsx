import Alert from "@mui/material/Alert";
import Typography from "@mui/material/Typography";

import type { UiError } from "../shared/messages";
import { ERROR_TEXT } from "../shared/text";

interface ProblemAlertProps {
  readonly error: UiError;
  readonly action?: React.ReactNode;
}

/** The plain-language message for an error, with the technical detail underneath. */
export const ProblemAlert = ({ error, action }: ProblemAlertProps): React.ReactElement => (
  <Alert severity={error.code === "no_profile" ? "info" : "error"} action={action}>
    {ERROR_TEXT[error.code]}
    {error.code !== "no_profile" && (
      <Typography variant="caption" component="div" color="text.secondary" sx={{ wordBreak: "break-word" }}>
        {error.detail}
      </Typography>
    )}
  </Alert>
);
