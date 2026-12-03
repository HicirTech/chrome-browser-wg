import { useCallback, useEffect, useState } from "react";

import type { HostStatus } from "../../shared/host-protocol";
import type { RoutingMode } from "../background/routing-state";
import { askBackground, type PopupState, type UiError, type UiRequest, type UiRequestType, type UiResult } from "../shared/messages";

/** How often an open popup refreshes the tunnel status line. */
const REFRESH_INTERVAL_MS = 2 * 1000;

export interface PopupModel {
  readonly state: PopupState | null;
  readonly hostStatus: HostStatus | null;
  /** The last failed load or action. */
  readonly error: UiError | null;
  readonly busy: boolean;
  /** Resolves true once the change took effect. */
  readonly setSite: (site: string, tabId: number, enabled: boolean) => Promise<boolean>;
  readonly setMode: (mode: RoutingMode) => Promise<boolean>;
  readonly reconnect: () => Promise<boolean>;
}

export const usePopupModel = (): PopupModel => {
  const [state, setState] = useState<PopupState | null>(null);
  const [hostStatus, setHostStatus] = useState<HostStatus | null>(null);
  const [error, setError] = useState<UiError | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const refreshState = (): void => {
      void askBackground({ type: "popupState" }).then((response) => response.ok && setState(response.result));
    };

    void askBackground({ type: "hostStatus" }).then((response) =>
      response.ok ? setHostStatus(response.result) : setError(response.error),
    );
    refreshState();
    const timer = setInterval(refreshState, REFRESH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, []);

  const perform = useCallback(async <T extends UiRequestType>(request: UiRequest<T>): Promise<UiResult<T> | null> => {
    setBusy(true);

    try {
      const response = await askBackground(request);
      setError(response.ok ? null : response.error);
      return response.ok ? response.result : null;
    } finally {
      setBusy(false);
    }
  }, []);

  /** Routing changes answer with the new popup state. */
  const changeRouting = useCallback(
    async (request: UiRequest<"setSite" | "setMode" | "reconnect">): Promise<boolean> => {
      const next = await perform(request);

      if (next !== null) {
        setState(next);
      }

      return next !== null;
    },
    [perform],
  );

  return {
    state,
    hostStatus,
    error,
    busy,
    setSite: (site, tabId, enabled) => changeRouting({ type: "setSite", site, tabId, enabled }),
    setMode: (mode) => changeRouting({ type: "setMode", mode }),
    reconnect: () => changeRouting({ type: "reconnect" }),
  };
};
