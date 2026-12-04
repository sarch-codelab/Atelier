import type {
  AccountStatus,
  AppState,
  DesktopSource,
  EncoderProbe,
  LogEntry,
  OutputSettings,
  PhoneInfo,
  PhoneLink,
  PhoneMetrics,
  PhonePairing,
  PhoneState,
  RemoteInfo,
  RundownItem,
  ScanResult,
  Scene,
  Source,
  SourceKind,
  SystemInfo,
  SystemStats,
} from './types';

declare global {
  interface Window {
    atelier: {
      isDev: boolean;
      smoke?: boolean;
      app: {
        ready: () => void;
      };
      config: {
        load: () => Promise<Partial<AppState> | null>;
        save: (data: Partial<AppState>) => Promise<{ ok: boolean; error?: string }>;
      };
      account: {
        status: () => Promise<AccountStatus>;
        login: () => Promise<{ ok: boolean; error?: string; status?: AccountStatus }>;
        logout: () => Promise<{ ok: boolean; error?: string; status?: AccountStatus }>;
        setConfig: (patch: {
          issuer: string;
          clientId: string;
        }) => Promise<{ ok: boolean; error?: string; status?: AccountStatus }>;
      };
      project: {
        save: (data: Partial<AppState>) => Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }>;
        open: () => Promise<{
          ok: boolean;
          canceled?: boolean;
          path?: string;
          data?: Partial<AppState>;
          error?: string;
        }>;
      };
      dialog: {
        open: (options?: {
          title?: string;
          properties?: string[];
          filters?: { name: string; extensions: string[] }[];
        }) => Promise<string | string[] | null>;
        openFolder: (options?: { title?: string }) => Promise<string | null>;
        saveRecording: (suggested: string) => Promise<string | null>;
      };
      file: {
        write: (path: string, data: ArrayBuffer) => Promise<{ ok: boolean; path?: string; error?: string }>;
        reveal: (path: string) => Promise<boolean>;
        scan: (dir: string, kinds?: ('video' | 'image' | 'audio')[]) => Promise<ScanResult>;
      };
      encoder: {
        probe: () => Promise<EncoderProbe>;
        start: (opts: {
          target: 'record' | 'stream';
          codec: 'h264' | 'vp8';
          inputFormat: 'webm' | 'matroska';
          outputPath?: string;
          rtmpUrl?: string;
          bitrateKbps?: number;
          videoEncoder?: 'auto' | 'x264' | 'nvenc' | 'qsv' | 'amf';
          forceTranscode?: boolean;
        }) => Promise<{ ok: boolean; error?: string; path?: string; encoder?: string }>;
        write: (target: 'record' | 'stream', chunk: ArrayBuffer) => void;
        stop: (target: 'record' | 'stream') => Promise<{ ok: boolean; code: number | null; stderr: string }>;
        abort: (target: 'record' | 'stream') => Promise<{ ok: boolean }>;
        onExit: (
          handler: (payload: { target: 'record' | 'stream'; code: number; detail?: string }) => void,
        ) => () => void;
        smokeKill?: (target: 'record' | 'stream') => Promise<{ ok: boolean }>;
      };
      asrun: {
        append: (entry: { type: string; detail?: string }) => Promise<{ ok: boolean; path?: string; error?: string }>;
        path: () => Promise<string>;
      };
      stream: {
        start: (opts: { url: string; format?: string }) => Promise<{
          ok: boolean;
          id?: string;
          url?: string;
          error?: string;
        }>;
        stop: (id: string) => Promise<{ ok: boolean }>;
        smokeCount?: () => Promise<number>;
      };
      remote: {
        start: () => Promise<RemoteInfo & { ok?: boolean }>;
        stop: () => Promise<{ ok: boolean }>;
        info: () => Promise<RemoteInfo>;
        push: (snapshot: Record<string, unknown>) => void;
        onCommand: (handler: (cmd: string[]) => void) => () => void;
      };
      recording: {
        autoPath: (suggested?: string) => Promise<string>;
      };
      phone: {
        start: () => Promise<{ ok: boolean; info: PhoneInfo; error?: string }>;
        stop: () => Promise<{ ok: boolean; info: PhoneInfo }>;
        status: () => Promise<PhoneInfo>;
        config: () => Promise<{ config: Record<string, unknown>; info: PhoneInfo }>;
        setConfig: (patch: Record<string, unknown>) => Promise<{
          ok: boolean;
          error?: string;
          config?: Record<string, unknown>;
          info?: PhoneInfo;
        }>;
        createPairing: (options?: { label?: string }) => Promise<PhonePairing>;
        cancelPairing: (code?: string) => Promise<{ ok: boolean }>;
        revoke: (linkId: string) => Promise<{ ok: boolean }>;
        forget: (linkId: string) => Promise<{ ok: boolean }>;
        offer: (payload: {
          linkId: string;
          pcId: string;
          sdp: string;
          iceRestart?: boolean;
        }) => Promise<{ ok: boolean }>;
        candidate: (payload: { linkId: string; pcId: string; candidate: RTCIceCandidateInit }) => void;
        setState: (payload: { linkId: string; state: PhoneLink['state']; detail?: string }) => void;
        setAttached: (payload: { linkId: string; attached: boolean }) => void;
        setMetrics: (payload: { linkId: string; metrics: PhoneMetrics }) => void;
        setTally: (payload: { entries: { linkId: string; onAir: boolean; scene?: string }[] }) => void;
        onPeer: (
          handler: (
            link: PhoneLink,
            greeting: { iceServers: RTCIceServer[]; secure: boolean; resumed?: boolean },
          ) => void,
        ) => () => void;
        onAnswer: (handler: (payload: { linkId: string; pcId: string; sdp: string }) => void) => () => void;
        onCandidate: (
          handler: (payload: { linkId: string; pcId: string; candidate: RTCIceCandidateInit }) => void,
        ) => () => void;
        onRestart: (handler: (payload: { linkId: string; pcId?: string; reason: string }) => void) => () => void;
        onClosed: (handler: (payload: { linkId: string; reason: string }) => void) => () => void;
        onLink: (handler: (link: PhoneLink) => void) => () => void;
        onLinks: (handler: (links: PhoneLink[]) => void) => () => void;
      };
      update: {
        check: () => Promise<{
          ok: boolean;
          current: string;
          latest?: string;
          notes?: string;
          url?: string;
          page?: string;
          sha256?: string;
          available?: boolean;
          error?: string;
        }>;
        open: (url: string) => Promise<{ ok: boolean }>;
        notify: (payload: { version: string }) => Promise<{ ok: boolean; error?: string }>;
        download: (payload: { url: string; version: string; sha256: string }) => Promise<{
          ok: boolean;
          path?: string;
          bytes?: number;
          sha256?: string;
          error?: string;
        }>;
        install: () => Promise<{ ok: boolean; path?: string; replaced?: boolean; error?: string }>;
        onProgress: (handler: (payload: { received: number; total: number }) => void) => () => void;
      };
      system: {
        info: () => Promise<SystemInfo>;
        stats: () => Promise<SystemStats>;
      };
      desktop: {
        sources: () => Promise<DesktopSource[]>;
        select: (id: string) => Promise<{ ok: boolean }>;
      };
      onLog: (handler: (payload: { kind: string; text: string }) => void) => () => void;
    };
    __atelierBoot?: string;
  }
}

export type {
  AccountStatus,
  AppState,
  DesktopSource,
  EncoderProbe,
  LogEntry,
  OutputSettings,
  PhoneInfo,
  PhoneLink,
  PhoneMetrics,
  PhonePairing,
  PhoneState,
  RemoteInfo,
  RundownItem,
  Scene,
  Source,
  SourceKind,
  SystemInfo,
  SystemStats,
};
