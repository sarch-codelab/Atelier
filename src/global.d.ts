import type {
  AppState,
  DesktopSource,
  EncoderProbe,
  LogEntry,
  OutputSettings,
  PhoneAccountInfo,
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
      config: {
        load: () => Promise<Partial<AppState> | null>;
        save: (data: Partial<AppState>) => Promise<{ ok: boolean; error?: string }>;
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
        onExit: (handler: (payload: { target: 'record' | 'stream'; code: number }) => void) => () => void;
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
        account: () => Promise<{ ok: boolean; account?: PhoneAccountInfo; error?: string; info?: PhoneInfo }>;
        login: (payload: { email: string; password: string; apiUrl?: string }) => Promise<{
          ok: boolean;
          error?: string;
          account?: PhoneAccountInfo;
          info?: PhoneInfo;
        }>;
        register: (payload: { email: string; password: string; name?: string; apiUrl?: string }) => Promise<{
          ok: boolean;
          error?: string;
          account?: PhoneAccountInfo;
          info?: PhoneInfo;
        }>;
        logout: () => Promise<{ ok: boolean; account?: PhoneAccountInfo; info?: PhoneInfo }>;
        revokeAccount: () => Promise<{
          ok: boolean;
          error?: string;
          account?: PhoneAccountInfo;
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
  AppState,
  DesktopSource,
  EncoderProbe,
  LogEntry,
  OutputSettings,
  PhoneAccountInfo,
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
