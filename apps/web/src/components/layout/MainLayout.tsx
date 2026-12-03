'use client';

import { useState } from 'react';
import {
  ActiveCallBar,
  FailedCallAlert,
  HeldCallBar,
  IncomingCallModal,
} from '@/components/call';
import { DialerModal } from '@/components/dialer/DialerModal';
import { ArrivalAlerts } from '@/components/messaging/ArrivalAlerts';
import { useCall } from '@/components/providers/CallProvider';
import { TooltipProvider } from '@/components/ui/tooltip';
import { callDockOf } from '@/lib/telephony/call-dock';
import { dialerStaysOpen } from '@/lib/telephony/incoming-offer';
import { Navbar } from './Navbar';
import { Sidebar } from './Sidebar';

interface MainLayoutProps {
  children: React.ReactNode;
}

export function MainLayout({ children }: MainLayoutProps) {
  const [isDialerOpen, setIsDialerOpen] = useState(false);
  const { callStatus, callError, incomingCall, heldCall } = useCall();

  // Closed in the render the offer first shows in, not in an effect after it,
  // so the dialer never covers the offer's buttons, not even for one frame.
  const dialerOpen = dialerStaysOpen(isDialerOpen, incomingCall);
  if (dialerOpen !== isDialerOpen) {
    setIsDialerOpen(dialerOpen);
  }

  const dock = callDockOf({ callStatus, callError });

  return (
    <TooltipProvider>
      {/* The tab count and the sound for a message that arrived elsewhere */}
      <ArrivalAlerts />
      <div className="h-screen flex flex-col bg-background">
        {/* Navbar */}
        <Navbar onOpenDialer={() => setIsDialerOpen(true)} />

        {/* Main Content Area */}
        <div className="flex-1 min-h-0 flex overflow-hidden">
          {/* Sidebar */}
          <Sidebar />

          {/* Content */}
          <main className="flex-1 overflow-auto">{children}</main>
        </div>

        {/* Docked under the page, which shrinks to make room for it */}
        {heldCall && <HeldCallBar />}
        {dock === 'call' && <ActiveCallBar />}
        {dock === 'failed-call' && <FailedCallAlert />}

        {/* Incoming Call Modal */}
        {incomingCall && <IncomingCallModal />}

        {/* Dialer Modal */}
        <DialerModal open={dialerOpen} onOpenChange={setIsDialerOpen} />
      </div>
    </TooltipProvider>
  );
}
