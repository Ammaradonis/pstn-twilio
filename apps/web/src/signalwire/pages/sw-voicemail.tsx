import { SwCard, SwPageHeader } from '../components/sw-ui';
import { useSwPhone } from '../hooks/use-sw-phone';

/** Voicemail needs an inbound SignalWire number. None is approved, so none exists. */
export function SwVoicemailPage() {
  const inbound = useSwPhone((state) => state.bootstrap?.platform.inboundAvailable ?? false);
  return (
    <div className="space-y-4">
      <SwPageHeader title="Voicemail">Messages left on a SignalWire number.</SwPageHeader>
      <SwCard title={inbound ? 'Voicemail' : 'No inbound number yet'}>
        <p className="text-sm text-slate-700">
          {inbound
            ? 'Voicemail is available.'
            : 'The SignalWire platform has no inbound phone number, so nobody can call it and no voicemail can be left. Buying a SignalWire number is a billable step that needs the owner’s approval; once one exists, inbound calls and voicemail are the next phase.'}
        </p>
      </SwCard>
    </div>
  );
}
