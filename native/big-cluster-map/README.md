# Big cluster map

Shows the phone's map from **Maps on cluster** on an iDrive 7 instrument
cluster in one of two modes:

- **behind** (the default): the map where BMW's own navigation map goes,
  behind both gauges, with the media widget taken off so nothing hides it.
  Every BMW readout stays in front of it: gauges, speed, gear, warnings.
- **big**: the map bigger, over the rev counter, from just right of the
  speedometer to near the cluster's right edge. The speedometer, the speed
  readout and the bottom bar (gear, drive mode, speed limit, outside
  temperature, range) stay BMW's.

Made for, and so far only laid out on, a **1 Series F40** cluster in its
Comfort view. **Not tested on a car yet.**

## How behind works

- The map stays in BMW's map area, under the gauges, where Maps on cluster
  draws it.
- While the map shows, an invisible layer (it draws nothing) keeps
  cluster-render's `panel` target on screen. While `panel` is on screen
  the cluster takes its media widget (slot 0x200) off, and puts it back
  when `panel` goes (cluster-render README.md "Preloading", seen on a car).
- When the map stops (no phone, no route), the layer hides and the media
  widget comes back about 8 s later (5 s here, 3 s of `panel`'s linger).

## How big works

- It hosts the map (cluster-render PROTOCOL.md "Hosting from layers") on
  cluster-render's `panel` target, 1920x720 over BMW's gauges, in one rect.
  Outside the rect nothing of BMW's is covered.
- It registers a map layout of the rect's shape with Maps on cluster
  (waze-on-cluster README.md "Map layouts"), so the phone draws its map for
  that shape. A new size reaches the phone at its next connection; until
  then the map is cropped to it.
- It shows only while Maps on cluster shows the map
  (`/run/waze-on-cluster/status.json` says `showing`, fresh): after it has
  for 1 s, and until it has not for 5 s. Otherwise the map is back at its
  normal size and `panel` is let go, so the cluster puts its media widget
  back.
- During a warning or with a door open, the cluster itself takes `panel`
  off screen and shows its own (cluster-render README.md "Arbitration").
- A thin frame with rounded corners is drawn around the map; it is the
  host's anchor, see-through inside.

## Limits that hold whatever the settings

`LIMITS` in `big_map_core.js`, estimated from a photo of an F40 cluster:
the rect never starts left of x 600 (the speedometer and its readout) and
never reaches below y 640 (the bottom bar). Check them with the calibration
grid on the car before driving with it.

## Settings

Over SSH, as root, on the head unit:

```sh
node /var/opt/big-cluster-map/current/big_map.js show
node /var/opt/big-cluster-map/current/big_map.js set mode=big      # or mode=behind
node /var/opt/big-cluster-map/current/big_map.js calibrate on
node /var/opt/big-cluster-map/current/big_map.js set x=700 y=40 w=1180 h=580
node /var/opt/big-cluster-map/current/big_map.js calibrate off
node /var/opt/big-cluster-map/current/big_map.js disable     # back to the normal map
node /var/opt/big-cluster-map/current/big_map.js enable
node /var/opt/big-cluster-map/current/big_map.js reset
```

| Setting | Default | |
|---|---|---|
| `enabled` | on | the tool at all |
| `mode` | behind | `behind` or `big` |
| `x`, `y`, `w`, `h` | 700, 40, 1180, 580 | big: the rect in the cluster's 1920x720 pixels; `w` is rounded down to a multiple of 4, `h` to even |
| `safe_margin` | 48 | big: how far inside the rect the phone keeps the car arrow and the route |
| `frame` | on | big: the line and fade round the map (the rounded corners stay) |
| `calibrate` | off | a grid over the whole cluster: a line every 40 px, yellow every 200 px, the rect in green, what the limits keep clear in red |

They are in `/var/opt/big-cluster-map/config.json`, kept across updates;
the service follows the file as it changes. `show` and `set` print what
they changed to keep within the limits.

## Calibrating on the car

Parked, ignition on, Maps on cluster showing the map:

1. `calibrate on`. Read where the speedometer's edge and the bottom bar are
   on the grid (yellow lines every 200 px, from the top-left corner).
2. `set x=... y=... w=... h=...` until the green rect covers what you want
   and none of BMW's readouts you need.
3. `calibrate off`, then reconnect the phone so it draws for the new shape.

## Build and test

```sh
node test/test_core.js      # settings, layout rules, status, debounce, shaders
node test/test_service.js   # the service against cluster-render's JS client and a fake service
                            # (from an idrive-apps checkout, or BIG_MAP_CR_CLIENT=<cluster_render_client.js>)
node ../../release/tool_artifact.js . --out /tmp/big-map --catalog
```

Install the kit from a USB stick through the Store (mgu-store
`deploy/mgu-install.js usb-repo <stick> /tmp/big-map`). It requires Maps on
cluster 0.18.0 and cluster-render 0.10.0 or later. Removing it in the Store
gives the cluster back as it was.

## Known limits

- behind: that `panel` on screen takes the media widget off was seen on a
  car (cluster-render README.md); on an F40's cluster it is not checked yet. If the widget stays,
  the tool changes nothing you can see.
- big: if you choose Assisted Driving View as the cluster's central display
  area, the big map does not know it and still covers the right side;
  disable it for that.
- In Sport view the cluster's gauges are laid out differently; the rect is
  not adjusted for it.
- Node 8 on the head unit: the code uses nothing newer.

GPL-3.0-or-later.
