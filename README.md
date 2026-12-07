# dim-example-rust

```sh
dimos-desktop install github.com/jeff-hykin/dim-example-rust
```

(or Desktop → App Store → **Install From URL** → `github.com/jeff-hykin/dim-example-rust`)

[![Use this template](https://img.shields.io/badge/Use%20this%20template-2ea44f?style=for-the-badge&logo=github)](https://github.com/jeff-hykin/dim-example-rust/generate)

A [dimOS Desktop](https://github.com/jeff-hykin/dimos-desktop-mirror) app with a Rust server (axum): pick it for
Bluetooth scans, UART ports, heavy video processing. Its page is the
[html example's](https://github.com/jeff-hykin/dim-example-html) page (topics, a camera, drive, notifications, RPCs)
plus a section for this server: its whole UI is [dimos-react](https://github.com/jeff-hykin/dimos-react), loaded by an
esm.sh import map (no build), with dim-app vendored instead of loaded by URL. Below: the server side. How apps work:
**[Making a dimOS app](https://github.com/jeff-hykin/dimos-desktop-mirror/blob/main/docs/create-apps/index.md)**.

![the whole example page inside Desktop](docs/images/page.png)

## Built by nix, started by Desktop

Desktop runs `nix build .#dimosApp`; a `bin/dimos-app-server` in the result is started and proxied at `/apps/<name>/`.

The server builds with [crane](https://github.com/ipetkov/crane): the dependencies are their own derivation, keyed only on
`Cargo.toml` / `Cargo.lock`, so an edit to `server/` recompiles just the server (seconds, not a full rebuild).

```nix
dimosApp = pkgs.writeShellScriptBin "dimos-app-server" ''
    exec ${server}/bin/dim-example-rust --frontend ${./frontend} "$@"
'';
```

## Read `DIMOS_APP`

Desktop passes one env var, a JSON object (`name`, `socket`, `dataDir`, `desktopUrl`, `zenohGatewayUrl`, ...). Read
the fields you use; new ones can appear.

```rust
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct DimosApp {
    name: Option<String>,
    socket: Option<String>,
    data_dir: Option<String>,
    desktop_url: Option<String>,
}

let given: DimosApp =
    std::env::var("DIMOS_APP").ok().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default();
```

## Serve on Desktop's unix socket

```rust
match given.socket {
    Some(socket) => {
        let _ = std::fs::remove_file(&socket);
        let listener = tokio::net::UnixListener::bind(&socket).expect("bind the socket Desktop gave");
        axum::serve(listener, router).await.expect("serve");
    }
    None => {
        // outside Desktop: `cargo run -- --port 8787`
        let listener = tokio::net::TcpListener::bind(format!("127.0.0.1:{port}")).await.expect("bind the port");
        axum::serve(listener, router).await.expect("serve");
    }
}
```

## Routes: the page, public endpoints, private ones

Requests arrive with `/apps/<name>` already removed.

```rust
let router = Router::new()
    .route("/api/hello", get(hello)) // public: the agent and other apps may call it
    .route("/api/notes", axum::routing::post(agent_note)) // public: the agent adds a note
    .route("/api/internal/notes", get(list_notes).post(page_note)) // private: this app's own page only
    .route("/", get(file)) // the page, from --frontend
    .route("/{*path}", get(file))
    .with_state(app);
```

`provides:` is an OpenAPI 3.1 document (dimos.yaml spec v1.3):

```yaml
provides:
    openapi: 3.1.0
    info: { title: Example (Rust), version: 1.0.0 }
    x-private: # only this app's own pages may call these
        - api/internal/*
    paths:
        /api/hello:
            get:
                summary: Who this app is, what dimos is running right now, and how many notes it holds
                x-dimos-role: context # in the agent's context while the app is focused
        /api/notes:
            post:
                summary: Add a note to the app's list (the person gets a notification)
                requestBody:
                    content:
                        application/json:
                            schema:
                                type: object
                                properties:
                                    text: { type: string, description: the note }
```

The page calls them at relative URLs (`frontend/own_server.js`):

```js
const hello = await json("api/hello")
await json("api/internal/notes", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: $("noteText").value }),
})
```

![api/hello and the notes list from the Rust server](docs/images/own-server.png)

## Call the dimos gateway from the server

```rust
async fn hello(State(app): State<Arc<App>>) -> Json<Value> {
    let launch = desktop(&app, "GET", "/gateways/dimos/active", None).await.and_then(|active| active.get("launch").cloned());
    ...
}
```

## Notify the person

When the agent posts a note, the server tells the person through Desktop.

```rust
let notice = json!({ "title": "A note from the agent", "body": text, "app": app.name });
desktop(&app, "POST", "/gateways/desktop/ui/notifications", Some(notice)).await;
```

![the notification after the agent POSTs api/notes](docs/images/agent-note.png)

## Keep state in `dataDir`

The checkout is replaced on update; `dataDir` isn't.

```rust
notes_file: PathBuf::from(data_dir).join("notes.json"),
```

## On the page: dimos-react, no build

`frontend/index.html` maps React and dimos-react to esm.sh (pinned tags, one React shared):

```html
<script type="importmap">
    {
        "imports": {
            "react": "https://esm.sh/react@19.2.0",
            "react/": "https://esm.sh/react@19.2.0/",
            "react-dom": "https://esm.sh/react-dom@19.2.0",
            "react-dom/": "https://esm.sh/react-dom@19.2.0/",
            "dimos-react": "https://esm.sh/gh/jeff-hykin/dimos-react@v0.3.2/src/index.ts?external=react,react-dom,three"
        }
    }
</script>
```

and `app.js` builds the page from its components (`AppProvider` follows Desktop's skin live), with the vendored SDK for
decoded topics and the camera (no network for the SDK on a robot):

```js
import { createElement as h } from "react"
import { AppProvider, Button, Card, MediaFrame, Stat } from "dimos-react"
import { DimApp } from "./dim-app/source/dim_app.js"

const app = new DimApp({
    msgDecodeEndpoint: "../../gateways/dimos/msgs.js",
    connectOptions: { heartbeatHz: 5, heartbeatMisses: 3 },
})

// the camera: the gateway's H.264 track, played by MediaFrame
useEffect(() => {
    const options = { delivery: "latest", maxHz: 30, encoding: "dimos_lcm_image" }
    return app.zenoh.subscribe(`dimos/${topic}/sensor_msgs.Image`, options, ({ mediaStream }) => {
        if (mediaStream) {
            setStream(mediaStream)
        }
    })
}, [topic])
h(MediaFrame, { stream, ref: video, placeholder: `waiting for /${topic}` })
```

What the page may do on zenoh is declared in `dimos.yaml` (spec v1.2, zenoh's ACL shape; deny by default):

```yaml
zenoh:
    default_permission: deny
    read:
        - id: odom-and-camera
          messages: [declare_subscriber, put] # subscribe, and receive its samples
          key_exprs: ["dimos/**/geometry_msgs.PoseStamped", "dimos/**/sensor_msgs.Image"]
          permission: allow
        - id: rpc
          messages: [query, reply] # app.call(): every run serves its RPCs under a random hex, so all of dimos/rpc/**
          key_exprs: ["dimos/rpc/**"]
          permission: allow
    write:
        - id: drive
          messages: [put] # the cmd_vel publisher (and its deadman)
          key_exprs: ["dimos/**/geometry_msgs.Twist"]
          permission: allow
```

Section 7 calls an RPC with `app.call("<instance name>.<method>", kwargs)` (a zenoh query, as modules call each other;
dim-app finds the instance's address, `dimos/rpc/runs/<hex>/modules/<instance name>`, new each run, by asking the
run's Coordinator), so the `rpc` rule above is all it needs; the picker's list (docs, params, skills) still comes from
`GET /gateways/dimos/active/modules`.

Refresh the vendored SDK:
`deno run -A https://raw.githubusercontent.com/jeff-hykin/dim-app/v0.27.1/tools/vendor.js frontend/dim-app`
(each file it already has, and what they import, at that tag).
Each page snippet is in the [html example's README](https://github.com/jeff-hykin/dim-example-html).

## Develop

```sh
cargo run -- --port 8787   # http://localhost:8787
nix build .#dimosApp       # what Desktop runs
dimos-desktop app check .  # dimos.yaml declares everything it calls
```

## Files

- `dimos.yaml`: the contract with Desktop (what it calls, what it offers)
- `flake.nix`: `nix build .#dimosApp`
- `server/main.rs`: the server
- `frontend/`: the page (`index.html`, `app.js`), `own_server.js` (section 8: its server's endpoints), `dim-app/`
  (the vendored SDK)
- `icon.svg`: its icon
