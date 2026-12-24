// WebSocket 客户端：自动重连、断开状态通知、事件分发

export class LiteChatSocket {
  constructor({ onEvent, onStatus }) {
    this.onEvent = onEvent;
    this.onStatus = onStatus;
    this.ws = null;
    this.manualClose = false;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
  }

  connect() {
    this.manualClose = false;
    clearTimeout(this.reconnectTimer);
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${protocol}//${location.host}/ws`;
    let socket;
    try {
      socket = new WebSocket(url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = socket;

    socket.onopen = () => {
      this.reconnectAttempt = 0;
      this.onStatus?.(true);
    };

    socket.onmessage = (evt) => {
      try {
        const parsed = JSON.parse(evt.data);
        if (parsed?.event) {
          this.onEvent?.(parsed.event, parsed.data || {});
        }
      } catch {
        // 忽略无效帧
      }
    };

    socket.onclose = (evt) => {
      this.ws = null;
      this.onStatus?.(false, evt.code);
      if (evt.code === 4001) {
        // 会话失效，不盲目重连
        this.onEvent?.('ws.unauthorized', {});
        return;
      }
      if (!this.manualClose) {
        this.scheduleReconnect();
      }
    };

    socket.onerror = () => {
      // 错误后交由 onclose 处理重连
    };
  }

  scheduleReconnect() {
    clearTimeout(this.reconnectTimer);
    const delay = Math.min(15_000, 1000 * 2 ** Math.min(this.reconnectAttempt, 4));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      if (!this.manualClose && navigator.onLine) {
        this.connect();
      }
    }, delay);
  }

  send(event, data = {}) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.ws.send(JSON.stringify({ event, data }));
    return true;
  }

  disconnect() {
    this.manualClose = true;
    clearTimeout(this.reconnectTimer);
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // 忽略
      }
      this.ws = null;
    }
  }
}
