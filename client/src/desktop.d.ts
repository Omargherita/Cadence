export interface DesktopStatus {
  readonly state: "idle" | "starting" | "running" | "error" | "lock_lost" | "shutting_down" | "stopped";
  readonly generation: number;
  readonly category: DesktopStatus["state"] | "lock" | "restore" | "python" | "database";
  readonly title: string;
  readonly message: string;
  readonly canRetry: boolean;
}

export interface CadenceDesktop {
  readonly isDesktop: true;
  readonly appVersion: string;
  getStatus(): Promise<DesktopStatus>;
  onStatusChange(callback: (status: DesktopStatus) => void): () => void;
  retryStartup(): Promise<void>;
  openExternal(url: string): Promise<void>;
}

declare global {
  interface Window {
    readonly cadenceDesktop?: CadenceDesktop;
  }
}
