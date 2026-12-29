import { BrowserRouter, Routes, Route } from 'react-router-dom'
import ErrorBoundary from './components/ErrorBoundary'
import Dashboard from './pages/Dashboard'
import Editor from './pages/Editor'
import ReportView from './pages/ReportView'
import ShortLink from './pages/ShortLink'
import Settings from './pages/Settings'
import StaffGate from './components/StaffGate'

function App() {
  return (
    <ErrorBoundary>
      <BrowserRouter basename="/dental-report">
        <Routes>
          <Route path="/" element={<StaffGate><Dashboard /></StaffGate>} />
          <Route path="/editor/:chartNumber" element={<StaffGate><Editor /></StaffGate>} />
          <Route path="/settings" element={<StaffGate><Settings /></StaffGate>} />
          <Route path="/report/:reportId" element={<ReportView />} />
          <Route path="/r/:code" element={<ShortLink />} />
        </Routes>
      </BrowserRouter>
    </ErrorBoundary>
  )
}

export default App
