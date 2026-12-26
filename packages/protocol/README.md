# @replayground/protocol

The types of the messages between the Replayground SDK and its local server. You do not need to install it yourself.

Both sides send one JSON object per line over a connection to `127.0.0.1`. The SDK sends `AgentMessage`, the server sends `ServerMessage`. `PROTOCOL_VERSION` goes up when an older side could not read a message. New optional fields do not change it.

MIT licensed.
