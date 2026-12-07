import { DurableObject } from "cloudflare:workers";

/**
 * 大会1つを担当するDurable Object。
 *
 * WebSocketはHibernation API（`ctx.acceptWebSocket`）で受ける。`server.accept()`と
 * `addEventListener`で受けると、接続がある間ずっと実行時間が課金される。
 * 休止から戻るとメモリ上の値は消えるため、残したい状態はSQLiteかソケットの添付に置く。
 */
export class QuizEvent extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // 生存確認はDurable Objectを起こさずに返す
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  override async fetch(_request: Request): Promise<Response> {
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.send(
      JSON.stringify({ type: "hello", connections: this.ctx.getWebSockets().length }),
    );
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    // 1005・1006は送信できない予約コード
    ws.close(code === 1005 || code === 1006 ? 1000 : code);
  }
}
