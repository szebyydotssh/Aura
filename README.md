# aura

<p align="center">
  <img src="https://szebyy.dev/docs/aurafuck.png" width="100%" alt="aura — another fucking music player." />

</p>

<p align="center">
  <sub>except this one doesn't suck.</sub>
  <br />
  <sub>use it bro its free and no fucking telemetry</sub>
</p>

---

so yeah, this is **aura**.

a rust-powered desktop music player built with tauri, vanilla javascript and with a little bit of learning effort.

why does it exist? because riff and liner fucking eating my whole ass pc and it was enough for me to build my own fucking alternative.

no electron. no react. no 400 dependencies just to display an album cover. no unnecessary bullshit.

just rust doing the heavy lifting while javascript minds its own business.

### fucking stack :

- **rust** — the actual brain. not some glorified javascript runtime.
- **tauri** — native desktop application framework.
- **rustypipe** — youtube integration and media extraction.
- **reqwest** — http requests and networking.
- **cpal** — cross-platform audio I/O.
- **cargo** — builds the fucking thing.
- **vanilla javascript** — because apparently you can build a UI without react ( love you meta )

### architecture

the application consists of two main parts:

**backend**
- rust-based application logic.
- asynchronous networking through reqwest.
- youtube integration through rustypipe.
- audio device interaction through cpal.
- frontend communication through tauri commands.

**frontend**
- vanilla html, css and javascript.
- tauri ipc communication.
- no frontend framework dependency.
- no unnecessary abstractions.

### getting started

requirements:
- fucking brain to type a few commands (necessary)
- rust & cargo
- node.js & npm
- tauri system dependencies

clone the repository:

```bash
git clone https://github.com/USERNAME/Aura.git
cd Aura
```

install dependencies:

```bash
npm install
```

run the fucking thing:

```bash
npm run tauri dev
```

### building

production build:

```bash
npm run tauri build
```

or compile the rust backend directly:

```bash
cd src-tauri
cargo build --release
```

### project structure

```text
aura/
├── src/                  # frontend
│   ├── assets/
│   ├── index.html
│   ├── main.js
│   └── styles.css
│
├── src-tauri/             # rust backend
│   ├── src/
│   ├── capabilities/
│   ├── icons/
│   ├── Cargo.toml
│   ├── Cargo.lock
│   └── tauri.conf.json
│
├── package.json
└── vite.config.js
```

### a few words from me

this project was built because i wanted something better. that's it.

not another fucking electron wrapper. not another bloated web app pretending to be native software.

and yeah you are kinda right, why did i not write in C or fucking binary? i have a life bud

just a music player, written in rust, with a frontend that knows its place.

riff? liner? respectfully, get your shit together.

### credits

- rust community — absolute legends.
- tauri, rustypipe, reqwest and cpal maintainers.
- rootless — love you, you're fucking great btw.

---

<p align="center">
  <sub>made by <a href="https://github.com/szebyydotssh">szebyydotssh</a></sub>
  <br />
  <sub>rust, caffeine and a questionable amount of spite.</sub>
  <br /><br />
  <sub>fuck riff. fuck liner. long live aura.</sub>
</p>
