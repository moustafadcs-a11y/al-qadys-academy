#!/bin/bash
# Double-click this file to start AlQady's Academy.
cd "$(dirname "$0")" || exit 1
if [ ! -x .venv/bin/python ]; then
  echo "Setting up for the first time (about a minute)..."
  python3 -m venv .venv && .venv/bin/pip install --quiet -r requirements.txt || { echo "Setup failed."; read -r; exit 1; }
fi
(sleep 1.5 && open "http://localhost:8321") &
.venv/bin/python server.py
