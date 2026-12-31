import { useState, useEffect, useMemo } from 'react';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faClock, faDownload } from '@fortawesome/pro-regular-svg-icons';
import {
  faBackwardStep,
  faForwardStep,
  faPause,
  faPlay,
  faVideoSlash,
} from '@fortawesome/pro-solid-svg-icons';
import './TimelapseModal.scss';
import Button from '../components/shared/Button.jsx';
import { orientationLabel } from './helpers.js';
import Dialog, { DialogCancel } from '../components/shared/Dialog.jsx';
import Skeleton from 'react-loading-skeleton';
import 'react-loading-skeleton/dist/skeleton.css';
import { getCookie } from "../shared/helpers.js";
import { API_HOST } from '../env.js';

// Moves a "YYYY-MM-DDTHH:mm" time by whole days. Read as UTC so the browser's own zone doesn't matter
const addDays = (time, days) => {
  const date = new Date(`${time}Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 16);
};

export default function TimelapseModal({ camera, selectedView, onClose }) {
  // Every time here is the camera's local time, worked out by the backend
  const [allFrames, setAllFrames] = useState([]);
  const [cameraNow, setCameraNow] = useState('');
  const [zone, setZone] = useState('');
  const [beginTime, setBeginTime] = useState('');
  const [endTime, setEndTime] = useState('');
  const [currentIndex, setCurrentIndex] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  // Missing until the view has been turned on once: it has no pictures on DriveBC before that
  const webcamId = selectedView?.drivebc_webcam_id;

  // 1. Fetch the frames once when camera or view changes
  useEffect(() => {
    if (!camera?.id) return;
    if (!webcamId) {
      setError('No timelapse for this view.');
      setLoading(false);
      return;
    }

    const fetchTimelapseList = async () => {
      setLoading(true);
      setError(null);
      try {
        const response = await fetch(
          `${API_HOST}/api/cameras/${camera.id}/timelapse/?view=${webcamId}`,
          {
            headers: {
              'X-CSRFToken': getCookie('csrftoken'),
            },
            credentials: 'include',
          }
        );

        if (!response.ok) {
          throw new Error(`Failed to load timelapse data: ${response.status}`);
        }

        const data = await response.json();
        setAllFrames(data.frames);
        setCameraNow(data.now);
        setZone(data.zone);
        // Figma: the past 24 hours by default
        setBeginTime(addDays(data.now, -1));
        setEndTime(data.now);
        setCurrentIndex(0);
      } catch (err) {
        console.error('Error fetching timelapse list:', err);
        setError('Unable to load timelapse images.');
      } finally {
        setLoading(false);
      }
    };

    void fetchTimelapseList();
  }, [camera?.id, webcamId]);

  // "YYYY-MM-DDTHH:mm" sorts by time as text; an empty field means no limit
  const isRangeValid = !beginTime || !endTime || beginTime < endTime;
  const frames = useMemo(
    () => isRangeValid
      ? allFrames.filter(({ time }) => {
          const minute = time.slice(0, 16);
          return (!beginTime || minute >= beginTime) && (!endTime || minute <= endTime);
        })
      : [],
    [allFrames, beginTime, endTime, isRangeValid]
  );

  // 2. Playback timer logic
  useEffect(() => {
    let interval = null;
    if (isPlaying && frames.length > 0) {
      interval = setInterval(() => {
        setCurrentIndex((prevIndex) => {
          if (prevIndex >= frames.length - 1) {
            setIsPlaying(false);
            return prevIndex;
          }
          return prevIndex + 1;
        });
      }, 500); // 500ms per frame
    }
    return () => clearInterval(interval);
  }, [isPlaying, frames]);

  // Construct proxy image URL for current frame
  const currentFrame = frames[currentIndex];
  const currentImageUrl = currentFrame
    ? `${API_HOST}/api/cameras/${camera.id}/timelapse-image/?view=${webcamId}&timestamp=${currentFrame.id}`
    : '';

  const handleNext = () => {
    if (currentIndex < frames.length - 1) {
      setCurrentIndex((prev) => prev + 1);
    }
  };

  const handlePrev = () => {
    if (currentIndex > 0) {
      setCurrentIndex((prev) => prev - 1);
    }
  };

  // Fetched first: browsers ignore `download` on links to another origin
  const handleSaveImages = async () => {
    if (!currentImageUrl) return;
    setError(null);
    try {
      const response = await fetch(currentImageUrl, { credentials: 'include' });
      if (!response.ok) throw new Error(`Failed to save image: ${response.status}`);
      const blobUrl = window.URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = blobUrl;
      link.download = `camera-${camera?.id}-frame-${currentFrame.time.replaceAll(/\D/g, '')}.jpg`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.URL.revokeObjectURL(blobUrl);
    } catch (err) {
      console.error('Failed to save timelapse image:', err);
      setError(err.message);
    }
  };

  // Figma: at most 31 days back
  const oldest = cameraNow && addDays(cameraNow, -31);

  const viewOrientation = selectedView?.orientation || '';
  const modalTitle = `Timelapse for ${camera?.title || 'Camera'}${
    viewOrientation ? ` - ${orientationLabel(viewOrientation)}` : ''
  }`;

  // Picks what to show in the display pane. Uses early returns instead of a
  // nested ternary (SonarCloud: extract nested ternary into a statement).
  const renderDisplayContent = () => {
    if (loading) {
      return <Skeleton containerClassName="timelapse-skeleton" height="100%" borderRadius={0} />;
    }

    if (error) {
      return (
        <div className="timelapse-placeholder">
          <FontAwesomeIcon icon={faVideoSlash} />
          <span>{error}</span>
        </div>
      );
    }

    if (frames.length === 0) {
      return (
        <div className="timelapse-placeholder">
          {isRangeValid ? 'No timelapse frames available for this timeframe.' : 'Beginning must be before Ending.'}
        </div>
      );
    }

    return <img src={currentImageUrl} alt={`Frame from ${currentFrame.time.replace('T', ' ')}`} />;
  };

  return (
    <Dialog
      icon={faClock}
      title={modalTitle}
      onClose={onClose}
      message
      actions={
        <>
          <Button size="dialog" onClick={handleSaveImages} disabled={frames.length === 0}>
            Save image
            <FontAwesomeIcon icon={faDownload} />
          </Button>
          <DialogCancel onClick={onClose} />
        </>
      }
    >
      <div className="timelapse-body">
        {/* 1. TIMEFRAME SELECTION */}
        <div className="timelapse-timeframe">
          <label className="timelapse-field">
            Beginning:
            <input
              type="datetime-local"
              className="ride-dialog__input"
              value={beginTime}
              min={oldest}
              max={endTime || cameraNow}
              disabled={!cameraNow}
              onChange={(e) => {
                setBeginTime(e.target.value);
                setCurrentIndex(0);
              }}
            />
          </label>
          <label className="timelapse-field">
            Ending:
            <input
              type="datetime-local"
              className="ride-dialog__input"
              value={endTime}
              min={beginTime || oldest}
              max={cameraNow}
              disabled={!cameraNow}
              onChange={(e) => {
                setEndTime(e.target.value);
                setCurrentIndex(0);
              }}
            />
          </label>
          <span title="The camera's local time">{zone}</span>
        </div>

        {/* 2. DISPLAY PANE */}
        <div className="timelapse-display">
          {renderDisplayContent()}
        </div>

        {/* 3. PLAY CONTROLS & SCRUBBER */}
        <div className="timelapse-controls">
          <div className="timelapse-play-controls">
            <button
              type="button"
              className="ctrl-btn"
              onClick={handlePrev}
              disabled={currentIndex === 0 || loading}
              aria-label="Previous frame"
            >
              <FontAwesomeIcon icon={faBackwardStep} />
            </button>

            <button
              type="button"
              className="ctrl-btn ctrl-btn--play"
              onClick={() => setIsPlaying(!isPlaying)}
              disabled={frames.length === 0 || loading}
              aria-label={isPlaying ? 'Pause' : 'Play'}
            >
              <FontAwesomeIcon icon={isPlaying ? faPause : faPlay} />
            </button>

            <button
              type="button"
              className="ctrl-btn"
              onClick={handleNext}
              disabled={currentIndex === frames.length - 1 || loading}
              aria-label="Next frame"
            >
              <FontAwesomeIcon icon={faForwardStep} />
            </button>
          </div>

          <input
            type="range"
            min="0"
            max={frames.length > 0 ? frames.length - 1 : 0}
            value={currentIndex}
            onChange={(e) => setCurrentIndex(Number(e.target.value))}
            disabled={frames.length === 0 || loading}
            className="timelapse-scrubber"
            aria-label={`Frame ${frames.length > 0 ? currentIndex + 1 : 0} of ${frames.length}`}
          />
        </div>
      </div>
    </Dialog>
  );
}
