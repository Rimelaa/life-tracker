@echo off
chcp 65001 >nul
cd /d F:\life-tracker
echo Opening Private Tracker locally at http://127.0.0.1:8080/
start "" http://127.0.0.1:8080/
python serve_local.py
