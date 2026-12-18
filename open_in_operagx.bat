@echo off
if exist "%LOCALAPPDATA%\Programs\Opera GX\launcher.exe" (
  start "" "%LOCALAPPDATA%\Programs\Opera GX\launcher.exe" --new-window "https://rimelaa.github.io/life-tracker/"
) else (
  start "" "%LOCALAPPDATA%\Programs\Opera GX\opera.exe" --new-window "https://rimelaa.github.io/life-tracker/"
)
