import { Link } from 'react-router-dom';
import { Container } from '@/components/container';
import { useAuthContext } from '@/auth';

const LINKS = [
  { title: 'Overview', path: '/ivr/overview', permission: 'dashboard:read' },
  { title: 'IVR Test', path: '/ivr/test', permission: 'ivr_test:use' },
  { title: 'Conversations', path: '/ivr/conversations', permission: 'conversations:read' },
  { title: 'Escalations', path: '/ivr/escalation-console', permission: 'escalations:read' },
  { title: 'Users', path: '/ivr/users', permission: 'users:read' }
];

const Footer = () => {
  const { hasPermission } = useAuthContext();
  const currentYear = new Date().getFullYear();

  return (
    <footer className="footer">
      <Container>
        <div className="flex flex-col md:flex-row justify-center md:justify-between items-center gap-3 py-5">
          <div className="flex order-2 md:order-1 gap-2 font-normal text-2sm">
            <span className="text-gray-500">{currentYear} &copy;</span>
            <span className="text-gray-600">Cloud IVR · AI voice IVR platform</span>
          </div>
          <nav className="flex flex-wrap justify-center order-1 md:order-2 gap-4 font-normal text-2sm text-gray-600">
            {LINKS.filter((link) => hasPermission(link.permission)).map((link) => (
              <Link key={link.path} to={link.path} className="hover:text-primary">
                {link.title}
              </Link>
            ))}
          </nav>
        </div>
      </Container>
    </footer>
  );
};

export { Footer };
