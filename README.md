# AITHER — Personalised Weather Experience

AITHER is a modular, highly customisable weather forecasting web application featuring live weather intelligence, 7 animated SVG weather scenes, a 15-widget drag-and-resize home-screen dashboard, an Apple Liquid Glass–inspired design system, and a secure Node.js proxy for the official AccuWeather API.

## Quick Start (Local Development)

1. Install Node.js 18+ and run:
   ```bash
   npm install
   ```
2. Copy `.env.example` to `.env` and add your AccuWeather Developer API key from https://developer.accuweather.com/:
   ```bash
   cp .env.example .env
   ```
3. Start the server:
   ```bash
   npm start
   ```
4. Open `http://localhost:3000`. In AITHER Settings, enter your deployed server HTTPS URL (or leave blank to use live Open-Meteo weather + CAMS Air Quality in standalone mode).

## Deployment

Deploy directly to **Render**, **Railway**, **Fly.io**, or any Node.js host:
- Build command: `npm install`
- Start command: `npm start`
- Environment variable: `ACCUWEATHER_API_KEY=<your_key>`
