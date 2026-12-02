import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { RealtimeService } from './realtime.service';
import { AuthService } from '../auth/auth.service';
import { corsOriginCheck } from '../../common/http-security';

@WebSocketGateway({
  namespace: '/ws/realtime',
  cors: {
    origin: corsOriginCheck(),
    credentials: true,
  },
})
export class RealtimeGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server!: Server;

  constructor(
    private readonly realtimeService: RealtimeService,
    private readonly auth: AuthService,
  ) {}

  /** Staff only: the client sends a ticket from POST /api/auth/ws-ticket (purpose realtime_gateway). */
  async handleConnection(client: Socket) {
    const ticket = (client.handshake.auth as any)?.ticket ?? client.handshake.query?.ticket;
    const principal = await this.auth
      .consumeWsTicket(String(ticket || ''), 'realtime_gateway', ['ivr_test:use'])
      .catch(() => null);
    if (!principal) {
      client.disconnect(true);
      return;
    }
    client.data.principal = principal;
    void this.realtimeService.registerClient(client);
  }

  handleDisconnect(client: Socket) {
    void this.realtimeService.unregisterClient(client.id);
  }

  @SubscribeMessage('session:start')
  async startSession(
    @MessageBody() payload: { domainCode: string; customerIdentifier?: string },
    @ConnectedSocket() client: Socket,
  ) {
    if (!client.data?.principal) return { ok: false, error: 'unauthorized' };
    return this.realtimeService.startSession(client.id, {
      domainCode: payload.domainCode,
      customerIdentifier: payload.customerIdentifier,
      allowedDomainId: client.data.principal.domainId,
    });
  }

  @SubscribeMessage('audio:chunk')
  async pushAudio(@MessageBody() payload: { audioBase64: string }, @ConnectedSocket() client: Socket) {
    if (!client.data?.principal) return { accepted: false };
    return this.realtimeService.handleAudioChunk(client.id, payload.audioBase64);
  }
}
