import { streamRetryDelay } from './media';

/** Número máximo de reintentos antes de darse por vencido. */
export const STREAM_RETRY_MAX = 3;

/**
 * Estado puro de la política de reintento de transmisión. Se puede instanciar
 * en tests con un scheduler falso para verificar el comportamiento sin DOM.
 */
export class StreamRetryController {
  /** El operador quiere transmitir (false = cancelado o agotado). */
  wanted = false;
  /** Intentos realizados hasta ahora. */
  attempt = 0;
  private timer: any = null;

  constructor(
    private readonly schedule: (cb: () => void, delay: number) => any = (cb, d) => setTimeout(cb, d),
    private readonly cancelTimer: (handle: any) => void = (h) => clearTimeout(h),
  ) {}

  /** El operador arranca una transmisión nueva. */
  start(): void {
    this.wanted = true;
    this.attempt = 0;
    this.clearTimer();
  }

  /** El operador corta o se agotaron los intentos. */
  cancel(): void {
    this.wanted = false;
    this.attempt = 0;
    this.clearTimer();
  }

  /** Un intento salió bien: se reinicia el contador. */
  onSuccess(): void {
    this.attempt = 0;
  }

  /**
   * La transmisión se cayó inesperadamente. Devuelve si se programó un
   * reintento, si se agotaron los intentos y la espera en ms.
   */
  onLost(isStreaming: () => boolean, retry: () => void | Promise<void>): {
    retry: boolean;
    exhausted: boolean;
    delay: number;
  } {
    if (!this.wanted) return { retry: false, exhausted: false, delay: 0 };
    if (this.attempt >= STREAM_RETRY_MAX) {
      this.wanted = false;
      return { retry: false, exhausted: true, delay: 0 };
    }
    this.attempt += 1;
    const delay = streamRetryDelay(this.attempt);
    this.timer = this.schedule(() => {
      if (!this.wanted || isStreaming()) return;
      void retry();
    }, delay);
    return { retry: true, exhausted: false, delay };
  }

  private clearTimer(): void {
    if (this.timer != null) {
      this.cancelTimer(this.timer);
      this.timer = null;
    }
  }
}
