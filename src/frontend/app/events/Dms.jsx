// React
import { useEffect, useState } from 'react';

// External imports
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { faXmark } from '@fortawesome/pro-solid-svg-icons';
import { format } from 'date-fns';

import { API_HOST } from '../env';
import { get } from '../shared/helpers';
import { getTz } from './forms/shared';

// Styling
import './Dms.scss';

const formatDate = (date, timezone) => {
  if (!date || !timezone) return '';
  date = new Date(date);
  const abbrev = getTz(date, timezone);
  return format(date, `E, MMM do, y, h:mm a '${abbrev}'`);
}

import dmsEastIconStatic from './icons/dms-east-static.png';
import dmsSouthIconStatic from './icons/dms-south-static.png';
import dmsWestIconStatic from './icons/dms-west-static.png';
import dmsNorthIconStatic from './icons/dms-north-static.png';

const DIRECTION = {
  Eastbound: dmsEastIconStatic,
  Northbound: dmsNorthIconStatic,
  Westbound: dmsWestIconStatic,
  Southbound: dmsSouthIconStatic,
}


function Message({ message, index }) {
  const status = message.trim() ? 'Active' : 'No message';
  const lines = message.split('\n');
  return (
    <div className="message display-item">
      <div className="message-title display-header">
        <span className="display-label">Display {index}</span>
        <div className={`status ${status}`}>{status}</div>
      </div>
      <div className='blackboard'>
        {lines.map((line, ii) => <div key={`${line}-${ii}`}>{line}</div>)}
      </div>
    </div>
  )
}


export default function DmsPreview({ sign, close }) {
  const [ timezone, setTimezone ] = useState();

  useEffect(() => {
    if (timezone) { return; }
    const location = {
      lng: sign.location.coordinates[0],
      lat: sign.location.coordinates[1],
    }
    get(`${API_HOST}/api/timezone`, location).then(data => setTimezone(data.timezone));
  }, [timezone]);

  return (
    <div className={`preview sign`}>

      <div className="preview__title">
        <div className="preview__title__name">
          <div className="icons">
            <img src={DIRECTION[sign.roadway_direction]} alt="" />
          </div>
          <div className="name-div">
            <p className="name">Dynamic message sign</p>
          </div>
        </div>
          <button
            className="close"
            type='button'
            aria-label="Close sign"
            onClick={close}
          ><FontAwesomeIcon icon={faXmark} /></button>
      </div>

      <div className="preview__content">
        <h2 className="direction">{sign.name}</h2>
        <div className='last-updated'>{formatDate(sign.updated_datetime_utc, timezone)}</div>
        <div className='dms-container'>
          <Message message={sign.message_display_1} index={1} />
          <Message message={sign.message_display_2} index={2} />
        </div>
      </div>

      { sign.id &&
        <div className="footer">
          Sign ID: { sign.id }
        </div>
      }
    </div>
  )
}
