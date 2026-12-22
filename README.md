# DM Hub

Music, ambience, effects and scenes for the game table. It runs on your own computer and is controlled from a browser page, on the computer itself or on a phone or tablet.

## Start it

You need [Node.js](https://nodejs.org) 18 or newer. There is nothing else to install. In this folder, run:

```bash
npm start
```

Open http://localhost:4700 and press **Play sound here** on the device connected to your speakers. Keep that page open while you play.

To use a phone or tablet as a remote control, start it with `npm run start:lan` instead and open the address it prints. While it runs like this, anyone on the same network can control it. If the phone can't connect, a firewall on the computer may be blocking port 4700.

To use another port: `PORT=4800 npm start`.

## Add your own sounds

1. Open the **Sounds** page and drop your files on it (MP3, OGG, OPUS, WAV, FLAC or M4A).
2. Check the name and choose the type:
   - **Music** plays one track at a time and repeats. Tracks fade into each other.
   - **Ambience** repeats without a gap, and several can play at once.
   - **Effect** plays once each time you press its button.
3. Press **Add**. The hub keeps its own copy, so you can move or delete the original.

The sounds that come with the hub are computer-generated placeholders without licence conditions. Delete them when you have better ones.

## Make a scene

Start the music and ambience you want, set their volumes, and press **Save what is playing as a scene**. To change a scene later, set it up the same way, press **⋯** on the scene and choose **Replace with what is playing now**.

## Where things are stored

Sounds and scenes are in `~/.local/share/dm-hub`, separate from the app, so you can replace the app folder without losing them. Copy that folder to make a backup. Set `DM_HUB_DATA` to use another one.

## Controlling it from other programs

Everything the page does goes through one address. The Stream Deck will use it too.

```bash
curl -X POST http://localhost:4700/api/command -H 'X-DM-Hub: 1' -d '{"type":"scene","id":"tavern"}'
```

| Command | Effect |
| --- | --- |
| `{"type":"scene","id":"…"}` | Start a scene |
| `{"type":"music","id":"…"}` | Play a track, or stop the music with `null` |
| `{"type":"ambience","id":"…","on":true,"volume":0.5}` | Turn an ambience on or off, or set its volume |
| `{"type":"effect","id":"…"}` | Play an effect |
| `{"type":"volume","channel":"music","delta":0.05}` | Turn a volume up or down, or set it with `value`. Channels: `master`, `music`, `ambience`, `effects` |
| `{"type":"pause"}` | Pause or resume the music |
| `{"type":"stop"}` | Stop everything |

`GET /api/state` lists all ids. `GET /api/events` is a live stream of changes (server-sent events).

## Changing the code

`src/server` is the hub, `src/web` is the page. After a change, run `npm install` once and then `npm test`, which builds and tests it. `tools/make_starter_sounds.py` generates the placeholder sounds.
