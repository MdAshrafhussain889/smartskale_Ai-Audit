# Quick Start

## Prerequisites
- Python 3.12+
- Node.js 18+
- OpenAI API key

## Setup

```bash
# 1. Clone & enter project
cd AI-Audit-Trail

# 2. Create .env
cp .env.example .env
# Edit .env and add your OPENAI_API_KEY

# 3. Backend
cd backend
python -m venv .venv
.venv\Scripts\activate          # Windows
pip install -r requirements.txt
python -m uvicorn main:app --reload --port 8000

# 4. Frontend (new terminal)
cd frontend
npm install
npm run dev

# 5. Travel Planner Agent (optional, new terminal)
cd travel_planner_agent
python -m venv .venv
.venv\Scripts\activate          # Windows
pip install -r requirements.txt
streamlit run app.py --server.port 8501
```

## Links

| Service | URL |
|---------|-----|
| Backend API | http://localhost:8000/docs |
| Frontend App | http://localhost:5173 |
| Travel Planner | http://localhost:8501 |

## 6. Chrome Extension (optional)

1. Open `chrome://extensions`
2. Enable **Developer mode** (top right)
3. Click **Load unpacked**
4. Select the `extension-debugger` folder
5. Click the extension icon in the toolbar to sign in

The extension auto-detects visits to ChatGPT, Copilot, Claude, and Gemini and logs them to the audit trail.

## Links

| Service | URL |
|---------|-----|
| Backend API | http://localhost:8000/docs |
| Frontend App | http://localhost:5173 |
| Travel Planner | http://localhost:8501 |

## Demo Login
On the frontend login page, select any demo user (Alice, Bob, or Priya). No password needed for the UI demo flow.
