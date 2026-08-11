import { useEffect, useState } from 'react';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import {
  faEnvelope,
  faPaperPlane,
} from '@fortawesome/pro-regular-svg-icons';
import './ServiceRequestModal.scss';
import Button from '../components/shared/Button.jsx';
import Dialog, { DialogCancel } from '../components/shared/Dialog.jsx';
import { API_HOST } from '../env.js';
import { driveBCCameraUrl } from './helpers.js';
import { getCookie } from "../shared/helpers.js";

const toOptions = (names, enabled) =>
  names.map((name, index) => ({ id: index, label: name, enabled }));

const buildBody = (camera, cameraName) => {
  const webcamId = camera?.views?.find((view) => view.drivebc_webcam_id)?.drivebc_webcam_id;

  return [
    'The following camera is experiencing technical problems and may require maintenance.',
    '',
    `Cam(s) affected: ${cameraName}`,
    'Time of outage:',
    'Symptoms of outage:',
    '',
    'More information about this camera:',
    `• Camera Control Panel: ${window.location.origin}/cameras/${camera?.id}`,
    ...(webcamId ? [`• DriveBC: ${driveBCCameraUrl(webcamId)}`] : []),
  ].join('\n');
};

export default function ServiceRequestModal({
  camera,
  onClose,
  onSuccess,
}) {
  const [toRecipients, setToRecipients] = useState([]);
  const [ccRecipients, setCcRecipients] = useState([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState(null);

  const cameraName =
    camera?.title || camera?.road?.name || 'Camera';

  const [subject, setSubject] = useState(
    `[Cameras] Maintenance Alert for ${cameraName}`
  );

  const [body, setBody] = useState(() => buildBody(camera, cameraName));

  useEffect(() => {
    const loadRecipients = async () => {
      try {
        const response = await fetch(`${API_HOST}/api/cameras/service-request-recipients/`, { credentials: 'include' });
        if (!response.ok) throw new Error(`Failed to load recipients: ${response.status}`);
        const data = await response.json();
        setToRecipients(toOptions(data.to, true));
        setCcRecipients(toOptions(data.cc, false));
      } catch (err) {
        console.error('Failed to load service request recipients:', err);
        setError('The recipients could not be loaded. Close this form and try again.');
      }
    };

    void loadRecipients();
  }, []);

  useEffect(() => {
    setSubject(
      `[Cameras] Maintenance Alert for ${cameraName}`
    );
  }, [cameraName]);

  const toggleRecipient = (id, type) => {
    if (type === 'to') {
      setToRecipients((current) =>
        current.map((recipient) =>
          recipient.id === id
            ? {
                ...recipient,
                enabled: !recipient.enabled,
              }
            : recipient
        )
      );
    }

    if (type === 'cc') {
      setCcRecipients((current) =>
        current.map((recipient) =>
          recipient.id === id
            ? {
                ...recipient,
                enabled: !recipient.enabled,
              }
            : recipient
        )
      );
    }
  };

  const handleSubmit = async (event) => {
    event.preventDefault();

    const selectedTo = toRecipients.filter(
      (recipient) => recipient.enabled
    );

    if (selectedTo.length === 0) {
      alert('Please select at least one recipient.');
      return;
    }

    if (!subject.trim()) {
      alert('Please enter a subject.');
      return;
    }

    if (!body.trim()) {
      alert('Please enter a message.');
      return;
    }

    try {
      setSending(true);
      setError(null);

      const response = await fetch(
        `${API_HOST}/api/cameras/${camera.id}/service-request/`,
        {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            'X-CSRFToken': getCookie('csrftoken'),
          },
          body: JSON.stringify({
            to: selectedTo.map((r) => r.label),
            cc: ccRecipients.filter((r) => r.enabled).map((r) => r.label),
            subject,
            body,
          }),
        }
      );

      if (!response.ok) {
        const errorBody = await response.json().catch(() => null);
        throw new Error(errorBody?.detail || `Failed to send: ${response.status}`);
      }

      onSuccess?.();
      onClose();
    } catch (err) {
      console.error('Failed to send service request:', err);
      setError(err.message);
      setSending(false);
    }
  };

  return (
    <Dialog
      icon={faEnvelope}
      title="Camera service request"
      onClose={onClose}
      onSubmit={handleSubmit}
      message
      actions={
        <>
          <Button size="dialog" type="submit" disabled={sending}>
            {sending ? 'Sending…' : 'Send request'}
            <FontAwesomeIcon icon={faPaperPlane} />
          </Button>
          <DialogCancel onClick={onClose} />
        </>
      }
    >
      <div className="service-request-fields">
        <RecipientRow
          label="To"
          recipients={toRecipients}
          type="to"
          onToggle={toggleRecipient}
        />

        {ccRecipients.length > 0 && (
          <RecipientRow
            label="CC"
            recipients={ccRecipients}
            type="cc"
            onToggle={toggleRecipient}
          />
        )}

        <input
          type="text"
          className="ride-dialog__input service-request-subject"
          aria-label="Subject"
          value={subject}
          onChange={(event) => setSubject(event.target.value)}
        />

        <textarea
          className="ride-dialog__input service-request-body"
          aria-label="Message"
          value={body}
          onChange={(event) => setBody(event.target.value)}
        />

        {error && <p className="ride-dialog__error" role="alert">{error}</p>}
      </div>
    </Dialog>
  );
}


function RecipientRow({
  label,
  recipients,
  type,
  onToggle,
}) {
  return (
    <div className="recipient-row">
      <span className="recipient-label">
        {label}
      </span>

      <div className="recipient-list">
        {recipients.map((recipient) => (
          <button
            key={recipient.id}
            type="button"
            className={`recipient-chip ${
              recipient.enabled
                ? 'recipient-chip--selected'
                : ''
            }`}
            aria-pressed={recipient.enabled}
            onClick={() =>
              onToggle(recipient.id, type)
            }
          >
            {recipient.label}
          </button>
        ))}
      </div>
    </div>
  );
}