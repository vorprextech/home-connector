# Rumah Kita Connector

A Home Assistant app that links Home Assistant to a family app through the family's own Supabase project.

- It only makes outgoing connections. No port is opened and no Home Assistant token leaves the house.
- It holds nothing about any home. The address and key arrive in a one-time link code and stay in the app's private storage.
- It can only switch lights, switches, fans, air conditioners and televisions, and run scenes, scripts and automations. It cannot open locks. Who may do what is decided by the family's database.
- It sends the names, rooms and states of those devices, plus locks, doors, windows, water leaks, temperature and humidity. Motion, cameras and locations are never sent. Titles are sent only for Spotify and YouTube Music on the one tablet that your family chose for music, and those two can be played, paused and skipped there, and its music volume set.
- Version 1.5.3 can make one set of routine changes, once. The set comes from the family's database and must match a fingerprint fixed in the code, so nothing else can be created or edited.
- If the NextFloor floor plan is installed, it also sends the rooms, walls, furniture and lamp positions with their 3D models, so the app can draw the same home. It never changes the plan.

To install: in Home Assistant open Settings, Apps, the store, then Repositories from the menu. Add `https://github.com/vorprextech/rumah-kita-connector`, install **Rumah Kita Connector**, paste the link code under Configuration, and start it.
