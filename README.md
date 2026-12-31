# HANDS

Draw with your hand in front of the camera. A square becomes a piano, a circle becomes a drum, a line becomes a string. Then play them with your fingers.

## Run

Open the page, press **Start**, allow the camera. The first load fetches about 22 MB (the hand-tracking model), so it needs a connection once.

- One finger draws. Two fingers move an instrument. Three fingers erase it.
- Touching an instrument plays it: each piano key, the drum centre and edge, each string.
- Hit strength comes from finger speed (a camera cannot measure pressure).
- `d` dims the background, `h` toggles the hand outline.
- `try with mouse` runs the whole thing without a camera.

## Stack

- `index.html`, `style.css` - the page, greys only, Merriweather.
- `app.js` - camera, hand reading, instruments, drawing, playing.
- `track.js` - pen smoothing: median of three, One Euro filter, deadband, spike gate.
- `shapes.js` - turns a drawn path into a square, a circle or a line.
- `audio.js` - piano, string (Karplus-Strong) and drum, all in Web Audio.

Hand tracking is MediaPipe Tasks Vision, loaded from jsDelivr at runtime. The model comes from Google's public storage. Nothing else is downloaded.
