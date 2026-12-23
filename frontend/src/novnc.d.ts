/** noVNC ships no types; this covers what BrowserView uses. */
declare module '@novnc/novnc' {
  export default class RFB extends EventTarget {
    constructor(target: HTMLElement, urlOrChannel: string | WebSocket);
    viewOnly: boolean;
    /** Whether a tap or click on the picture takes the focus (default true). */
    focusOnClick: boolean;
    scaleViewport: boolean;
    resizeSession: boolean;
    background: string;
    disconnect(): void;
    /** A key press and release when down is left out. */
    sendKey(keysym: number, code: string | null, down?: boolean): void;
  }
}
