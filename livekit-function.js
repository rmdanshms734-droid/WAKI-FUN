async function connectLiveKit(name) {
  if (liveConnecting || liveRoom) return;

  liveConnecting = true;

  try {
    const response = await fetch('/api/livekit/token', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({room: name})
    });

    const credentials = await response.json();

    if (!response.ok || !credentials.token) {
      throw new Error(credentials.error || 'تعذر الحصول على رمز الدخول');
    }

    const room = new LivekitClient.Room();
    await room.connect(credentials.serverUrl, credentials.token);
    liveRoom = room;

    room.on(LivekitClient.RoomEvent.TrackSubscribed, (track) => {
      if (track.kind === LivekitClient.Track.Kind.Audio) {
        const element = track.attach();
        element.autoplay = true;
        document.body.appendChild(element);
      }
    });

    alert('تم الاتصال بالغرفة الصوتية');

  } catch (error) {
    console.error('LiveKit:', error);
    alert('تعذر الاتصال الصوتي: ' + error.message);
  } finally {
    liveConnecting = false;
  }
}
