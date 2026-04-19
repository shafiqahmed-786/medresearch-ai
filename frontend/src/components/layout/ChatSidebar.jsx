import React from 'react';

const ChatSidebar = ({ messages, isLoading }) => {
  return (
    <div className="chat-sidebar">
      <div className="messages">
        {messages.map((message, index) => (
          <div key={index} className={`message ${message.isUser ? 'user' : 'assistant'}`}>
            {message.text}
          </div>
        ))}
        {isLoading && <div className="loading">Thinking...</div>}
      </div>
    </div>
  );
};

export default ChatSidebar;