type Signal = { type: "signal"; to: string; sdp?: string; candidate?: string };
type Peer = {
  connection: RTCPeerConnection;
  channel?: RTCDataChannel;
  polite: boolean;
  makingOffer: boolean;
  ignoreOffer: boolean;
  settingRemoteAnswer: boolean;
};

export class RTCMesh {
  private readonly peers = new Map<string, Peer>();

  constructor(
    private readonly localId: string,
    private readonly iceServers: RTCIceServer[],
    private readonly sendSignal: (signal: Signal) => void,
    private readonly onMessage: (message: unknown) => void,
  ) {}

  add(phoneId: string): void {
    if (phoneId === this.localId || this.peers.has(phoneId)) return;
    const connection = new RTCPeerConnection({ iceServers: this.iceServers });
    const peer: Peer = {
      connection,
      polite: this.localId > phoneId,
      makingOffer: false,
      ignoreOffer: false,
      settingRemoteAnswer: false,
    };
    this.peers.set(phoneId, peer);
    if (this.localId < phoneId) {
      peer.channel = connection.createDataChannel("nudge", { ordered: true });
      this.attachDataChannel(peer.channel);
    }
    connection.ondatachannel = (event) => {
      peer.channel = event.channel;
      this.attachDataChannel(event.channel);
    };
    connection.onicecandidate = (event) => {
      if (event.candidate) this.sendSignal({ type: "signal", to: phoneId, candidate: event.candidate.toJSON().candidate });
    };
    connection.onnegotiationneeded = async () => {
      try {
        peer.makingOffer = true;
        await connection.setLocalDescription();
        if (connection.localDescription?.sdp) {
          this.sendSignal({ type: "signal", to: phoneId, sdp: JSON.stringify(connection.localDescription.toJSON()) });
        }
      } catch {
        // A later negotiation or ICE restart can recover this peer.
      } finally {
        peer.makingOffer = false;
      }
    };
    connection.onconnectionstatechange = () => {
      if (connection.connectionState === "failed") connection.restartIce();
      if (connection.connectionState === "closed") this.remove(phoneId);
    };
  }

  async receive(phoneId: string, signal: { sdp?: string; candidate?: string }): Promise<void> {
    this.add(phoneId);
    const peer = this.peers.get(phoneId);
    if (!peer) return;
    const { connection } = peer;
    try {
      if (signal.sdp) {
        let description: RTCSessionDescriptionInit;
        try {
          description = JSON.parse(signal.sdp) as RTCSessionDescriptionInit;
        } catch {
          description = {
            type: signal.sdp.includes("a=setup:actpass") ? "offer" : "answer",
            sdp: signal.sdp,
          };
        }
        const readyForOffer =
          !peer.makingOffer &&
          (connection.signalingState === "stable" || peer.settingRemoteAnswer);
        const collision = description.type === "offer" && !readyForOffer;
        peer.ignoreOffer = !peer.polite && collision;
        if (peer.ignoreOffer) return;
        peer.settingRemoteAnswer = description.type === "answer";
        await connection.setRemoteDescription(description);
        peer.settingRemoteAnswer = false;
        if (description.type === "offer") {
          await connection.setLocalDescription();
          if (connection.localDescription?.sdp) {
            this.sendSignal({ type: "signal", to: phoneId, sdp: JSON.stringify(connection.localDescription.toJSON()) });
          }
        }
      } else if (signal.candidate && !peer.ignoreOffer) {
        await connection.addIceCandidate({ candidate: signal.candidate });
      }
    } catch {
      peer.settingRemoteAnswer = false;
    }
  }

  send(message: unknown): void {
    const serialized = JSON.stringify(message);
    for (const peer of this.peers.values()) {
      const channel = peer.channel;
      if (channel?.readyState === "open") channel.send(serialized);
    }
  }

  remove(phoneId: string): void {
    const peer = this.peers.get(phoneId);
    if (!peer) return;
    peer.connection.close();
    this.peers.delete(phoneId);
  }

  close(): void {
    for (const phoneId of this.peers.keys()) this.remove(phoneId);
  }

  private attachDataChannel(channel: RTCDataChannel): void {
    channel.onmessage = (event) => {
      try {
        this.onMessage(JSON.parse(String(event.data)) as unknown);
      } catch {
        // Ignore malformed peer data.
      }
    };
    channel.onopen = () => undefined;
  }
}
